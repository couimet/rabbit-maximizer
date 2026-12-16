import { type PullRequestRepository, type SystemStateRepository } from './db/index.js';
import { type CoderabbitGitHubClient, type GitHubRateLimitGate, isPRClosedWithoutMerge, isPRMerged, splitRepo } from './github/index.js';
import type { ProbeFactory } from './probes/index.js';
import type { ScannedPR, ScanResult } from './types/index.js';
import { MS_PER_SECOND } from './utils/index.js';
import type { Config } from './config.js';
import { getPrStateFromGitHubValue, PrState } from './domain.js';
import { TYPES } from './server-domain.js';
import type { BootPhase } from './services.js';

import type { Logger } from '@couimet/logger-contract';
import { inject, injectable } from 'inversify';

@injectable()
export class PrScanner {
  /* c8 ignore start — decorator emit branches */
  constructor(
    @inject(TYPES.CoderabbitGitHubClient)
    private readonly github: CoderabbitGitHubClient,
    @inject(TYPES.PullRequestRepository)
    private readonly pullRequests: PullRequestRepository,
    @inject(TYPES.ProbeFactory)
    private readonly probeFactory: ProbeFactory,
    @inject(TYPES.SystemStateRepository)
    private readonly systemState: SystemStateRepository,
    @inject(TYPES.Config)
    private readonly config: Config,
    @inject(TYPES.GitHubRateLimitGate)
    private readonly rateLimitGate: GitHubRateLimitGate,
    @inject(TYPES.BootPhase)
    private readonly bootPhase: BootPhase,
    @inject(TYPES.Logger)
    private readonly log: Logger,
  ) {}
  /* c8 ignore stop */

  async scan(): Promise<ScanResult> {
    const probe = this.probeFactory.createPrScannerProbe();

    const now = new Date();

    let opened = 0;
    let updated = 0;
    const scannedPRs: ScannedPR[] = [];
    let scanResult: ScanResult = { opened: 0, updated: 0, scannedPRs: [] };
    let scanFailure: unknown;

    probe.scanStarted();

    // The finally settles the boot phase on every exit, including the early
    // returns. A rate-limit abort keeps the phase unchanged, because the tick
    // did not fail; only a real error records a failure.
    try {
      if (this.rateLimitGate.isBlocked()) {
        probe.skippedRateLimit();
        return scanResult;
      }

      try {
        const lastScanCompletedAt = await this.systemState.getLastScanCompletedAt(undefined);
        if (lastScanCompletedAt) {
          const elapsedMs = now.getTime() - lastScanCompletedAt.getTime();
          const intervalMs = this.config.PR_SCANNER_INTERVAL_SEC * MS_PER_SECOND;
          if (elapsedMs < intervalMs) {
            probe.skipped(elapsedMs, intervalMs);
            return scanResult;
          }
        }
      } catch (err: unknown) {
        scanFailure = err;
        probe.failed(err);
        return scanResult;
      }

      try {
        await this.systemState.setLastScanStartedAt(now, undefined);
      } catch (err: unknown) {
        probe.failedToPersistScanStartedAt(err);
      }

      try {
        const discoveredPRs = await this.github.listOpenPRs(this.config.REPO_FILTER);
        const discoveredKeys = new Set(discoveredPRs.map((p) => `${p.repoFullName}#${p.prNumber}`));

        // Upsert each discovered PR
        for (const pr of discoveredPRs) {
          try {
            const { owner, repo } = splitRepo(pr.repoFullName);
            const existing = await this.pullRequests.findByRepoAndPr(pr.repoFullName, pr.prNumber, undefined);
            let headSha: string | undefined;
            let headCommittedAt: Date | undefined;
            try {
              headSha = await this.github.getPRHeadSha(owner, repo, pr.prNumber);
              if ((existing?.head_sha ?? null) !== headSha) {
                // One commit fetch per push: the timestamp only changes with the head.
                headCommittedAt = new Date(await this.github.getCommitCommittedAt(owner, repo, headSha));
              }
            } catch (err: unknown) {
              if (await this.rateLimitGate.recordError(err)) {
                return scanResult;
              }
              // The title and author refresh must still land, or ignore rules read the
              // stale row for this scan and every scan until a later head lookup succeeds.
              probe.caughtError(pr.repoFullName, pr.prNumber, err);
            }
            const result = await this.pullRequests.upsert(pr.repoFullName, pr.prNumber, {
              prTitle: pr.prTitle,
              prState: PrState.open,
              authorLogin: pr.authorLogin,
              headSha,
              headCommittedAt,
            });
            scannedPRs.push({ repoFullName: pr.repoFullName, prNumber: pr.prNumber, pullRequestId: result.id, prTitle: pr.prTitle });
            if (result.created) {
              opened++;
            } else {
              updated++;
            }
          } catch (err: unknown) {
            probe.caughtError(pr.repoFullName, pr.prNumber, err);
          }
        }

        probe.discovered(opened, updated);

        // Detect closures: PRs in DB with pr_state='open' but not in GitHub's open list
        const dbOpenPRs = await this.pullRequests.findByPrState(PrState.open);
        let closed = 0;
        for (const dbPR of dbOpenPRs) {
          const key = `${dbPR.repo_full_name}#${dbPR.pr_number}`;
          if (!discoveredKeys.has(key)) {
            try {
              const prState = await this.github.getPRState(dbPR.repo_full_name, dbPR.pr_number);
              void getPrStateFromGitHubValue(prState.state);
              if (isPRMerged(prState)) {
                await this.pullRequests.upsert(dbPR.repo_full_name, dbPR.pr_number, { prState: PrState.merged, mergedAt: new Date(prState.merged_at!) });
                closed++;
              } else if (isPRClosedWithoutMerge(prState)) {
                await this.pullRequests.upsert(dbPR.repo_full_name, dbPR.pr_number, { prState: PrState.closed, closedAt: new Date(prState.closed_at!) });
                closed++;
              }
            } catch (err: unknown) {
              if (await this.rateLimitGate.recordError(err)) {
                return scanResult;
              }
              probe.caughtError(dbPR.repo_full_name, dbPR.pr_number, err);
            }
          }
        }

        if (closed > 0) {
          probe.detectedClosures(closed);
        }

        try {
          await this.systemState.setLastScanCompletedAt(new Date(), undefined);
        } catch (err: unknown) {
          probe.failedToPersistScanCompletedAt(err);
        }

        probe.completed(opened, updated, closed);

        scanResult = { opened, updated, scannedPRs };
      } catch (err: unknown) {
        if (await this.rateLimitGate.recordError(err)) {
          return scanResult;
        }
        scanFailure = err;
        probe.failed(err);
      }

      return scanResult;
    } finally {
      if (scanFailure === undefined) {
        this.bootPhase.scanSettled();
      } else {
        this.bootPhase.scanFailed(scanFailure);
      }
    }
  }
}
