import { DocumentationLink } from '../components/documentation-link.js';
import { Observability } from '../components/observability/page.js';
import { ScopeGuard } from '../components/user-management/scope-guard.js';
export default function Usage() {
  return (
    <ScopeGuard id="usage" title="Usage" guide={<DocumentationLink slug="spend-and-usage">Usage guide</DocumentationLink>}>
      <Observability kind="usage" />
    </ScopeGuard>
  );
}
