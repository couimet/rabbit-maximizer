import { useStartupPhase } from '../context/index.js';

/** Marks section data that predates the end of the first scan. */
const UnverifiedNote = () => {
  const { phase } = useStartupPhase();

  if (phase === 'ready') return null;

  return (
    <p className="unverified-note" role="note">
      Unverified: the backend has not finished its first scan.
    </p>
  );
};

export default UnverifiedNote;
