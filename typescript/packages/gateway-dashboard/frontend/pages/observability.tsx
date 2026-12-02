import { DocumentationLink } from '../components/documentation-link.js';
import { Observability } from '../components/observability/page.js';
import { ScopeGuard } from '../components/user-management/scope-guard.js';
export default function Traces() {
  return (
    <ScopeGuard id="observability" title="Observability" guide={<DocumentationLink slug="requests-and-sessions">Observability guide</DocumentationLink>}>
      <Observability kind="traces" />
    </ScopeGuard>
  );
}
