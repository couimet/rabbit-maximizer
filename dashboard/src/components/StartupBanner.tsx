import { useStartupPhase } from '../context/index.js';

import './StartupBanner.css';

const StartupBanner = () => {
  const { phase, detail } = useStartupPhase();

  if (phase === 'ready') return null;

  if (phase === 'failed') {
    return (
      <div className="startup-banner startup-banner--failed" role="alert">
        <img src="/logo.png" alt="" className="startup-banner__logo" aria-hidden="true" />
        <div className="startup-banner__body">
          <strong className="startup-banner__title">The first scan failed.</strong>
          <span>{detail ?? 'No detail was recorded.'}</span>
          <span>The backend retries on the poll interval. Data below comes from an earlier run.</span>
        </div>
      </div>
    );
  }

  return (
    <div className="startup-banner" role="status">
      <img src="/logo.png" alt="" className="startup-banner__logo" aria-hidden="true" />
      <div className="startup-banner__body">
        <strong className="startup-banner__title">Rabbit Maximizer is warming up.</strong>
        <span>The first GitHub scan is running. Data below comes from an earlier run until it finishes.</span>
      </div>
    </div>
  );
};

export default StartupBanner;
