import { usePublicConfig } from '../context/PublicConfigContext';

export default function SupportLink() {
  const { supportUrl } = usePublicConfig();
  if (!supportUrl) return null;
  return (
    <aside className="support-link">
      <a href={supportUrl} target="_blank" rel="noopener noreferrer">☕ Support the creator</a>
      <span>Entirely optional. It does not unlock anything.</span>
    </aside>
  );
}
