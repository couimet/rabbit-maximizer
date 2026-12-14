import { EventHistory, GlobalErrorBanner, StartupBanner, SummaryStats } from './components/index.js';
import { ConfigProvider, type DashboardConfig, ErrorProvider, StartupProvider } from './context/index.js';
import { detectLocalTimezone, getTimezoneLabel, TimezoneProvider, useTimezone } from './index.js';

import { useMemo, useState } from 'react';

type Tab = 'summary' | 'events';

const TABS: { key: Tab; label: string }[] = [
  { key: 'summary', label: 'Summary' },
  { key: 'events', label: 'Events' },
];

const AppContent = () => {
  const [activeTab, setActiveTab] = useState<Tab>('summary');
  const { timezone, setTimezone } = useTimezone();
  const localTz = useMemo(() => detectLocalTimezone(), []);

  return (
    <div className="dashboard">
      <header className="dashboard-header">
        <img src="/logo.png" alt="Rabbit Maximizer" className="logo" width="256" height="256" />
        <h1>Rabbit Maximizer</h1>
        <div className="timezone-selector">
          <label htmlFor="timezone-select">Timezone:</label>
          <select id="timezone-select" className="timezone-select" value={timezone} onChange={(e) => setTimezone(e.target.value)}>
            <option value="UTC">{getTimezoneLabel('UTC')}</option>
            {localTz !== 'UTC' && <option value={localTz}>{getTimezoneLabel(localTz)}</option>}
          </select>
        </div>
        <nav className="tabs" role="tablist">
          {TABS.map(({ key, label }) => (
            <button
              key={key}
              id={`tab-${key}`}
              role="tab"
              className={`tab${activeTab === key ? ' active' : ''}`}
              aria-selected={activeTab === key}
              aria-controls={`panel-${key}`}
              onClick={() => setActiveTab(key)}
            >
              {label}
            </button>
          ))}
        </nav>
      </header>
      <main className="dashboard-content">
        <ErrorProvider>
          <GlobalErrorBanner />
          <StartupBanner />
          <div role="tabpanel" id="panel-summary" aria-labelledby="tab-summary" hidden={activeTab !== 'summary'}>
            {activeTab === 'summary' && <SummaryStats />}
          </div>
          <div role="tabpanel" id="panel-events" aria-labelledby="tab-events" hidden={activeTab !== 'events'}>
            {activeTab === 'events' && <EventHistory />}
          </div>
        </ErrorProvider>
      </main>
      <footer className="dashboard-footer">
        <a href="https://github.com/couimet/rabbit-maximizer" target="_blank" rel="noopener noreferrer">
          github.com/couimet/rabbit-maximizer
        </a>
      </footer>
    </div>
  );
};

const App = ({ config }: { config: DashboardConfig }) => (
  <TimezoneProvider>
    <ConfigProvider config={config}>
      <StartupProvider>
        <AppContent />
      </StartupProvider>
    </ConfigProvider>
  </TimezoneProvider>
);

export default App;
