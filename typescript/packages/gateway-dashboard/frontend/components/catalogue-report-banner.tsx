/** @jsxRuntime automatic @jsxImportSource react */
import { useEffect, useState } from 'react';
import { catalogueChangeCounts, catalogueChangeLine, foldCatalogueChanges, parseCatalogueReports, type CatalogueUpgradeReport } from '../../src/catalogue-report.js';
import { HttpError, useGateway } from './gateway.js';
import { useUserManagement } from './user-management/features.js';
import { samePrincipal } from './user-management/return-notice.js';

export function CatalogueReportBannerView({ reports, error, busy, canManage, onAcknowledge }: {
  readonly reports: readonly CatalogueUpgradeReport[];
  readonly error: string;
  readonly busy: boolean;
  readonly canManage: boolean;
  readonly onAcknowledge: (id: string) => void;
}) {
  const pending = reports.filter((report) => report.acknowledgedAt === null);
  if (pending.length === 0 && !error) return null;
  return <div className="um-banners">
    {error && <div className="um-banner warn" role="alert">{error}</div>}
    {pending.map((report) => <section key={report.id} className="um-banner warn catalogue-report-banner" role="status" aria-label="Catalogue updated">
      <strong>The installed catalogue was updated.</strong>{' '}
      {report.modelChanges === undefined && report.comparisonUnavailable ? 'Model comparison unavailable.'
        : report.modelChanges === undefined
        ? <>Models added: {report.modelsAdded.length}; removed: {report.modelsRemoved.length};</>
        : (({ added, changed, removed }) => <>Models added: {added}; changed: {changed}; removed: {removed};</>)(catalogueChangeCounts(report.modelChanges))}
      {' '}{report.comparisonUnavailable ? 'Price comparison unavailable.' : <>endpoint price changes: {report.priceChanges.length}{report.disabled.length > 0 ? ';' : '.'}</>}
      {report.disabled.length > 0 && <> disabled admin entries: {report.disabled.length}.</>}
      {report.verdict === 'review' && ' This change required review.'}
      <details><summary>Review catalogue changes</summary>
        {canManage && report.reasons && report.reasons.length > 0 && <>
          <h3>Why this change required review</h3>
          <ul>{report.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
        </>}
        <p>Activated {report.timestamp}. Report {report.id}</p>
        <p>Source: <code>{report.source}</code><br />Target: <code>{report.target}</code></p>
        <p>Previous catalogue backup: <code>{report.backup}</code></p>
        {report.modelChanges !== undefined && (({ listed, requestHandlingOnly }) => <><h3>What changes for each model</h3>
          {listed.length === 0 ? <p>None</p> : <ul>{listed.map((change) => <li key={catalogueChangeLine(change)}>{catalogueChangeLine(change)}</li>)}</ul>}
          {requestHandlingOnly.length > 0 && <details><summary>{requestHandlingOnly.length} {requestHandlingOnly.length === 1 ? 'model' : 'models'} changed only in request handling, not in hosts, prices, limits or capabilities</summary>
            <p>{requestHandlingOnly.join(', ')}</p></details>}</>)(foldCatalogueChanges(report.modelChanges))}
        {report.modelChanges === undefined && !report.comparisonUnavailable && <><h3>Models added</h3><p>{report.modelsAdded.join(', ') || 'None'}</p>
          <h3>Models removed</h3><p>{report.modelsRemoved.join(', ') || 'None'}</p></>}
        <h3>Prices and schedules</h3>
        {report.comparisonUnavailable ? <p>Price comparison unavailable.</p> : report.priceChanges.length === 0 ? <p>None</p> : report.priceChanges.map((change) => <details key={change.endpointId}>
          <summary>{change.endpointId}</summary><p>Before</p><pre>{JSON.stringify(change.before, null, 2)}</pre>
          <p>After</p><pre>{JSON.stringify(change.after, null, 2)}</pre>
        </details>)}
        {report.disabled.length > 0 && <>
          <h3>Disabled admin entries</h3>
          <ul>{report.disabled.map((entry, index) => <li key={index}>{entry.kind}: {entry.id} — {entry.reason}</li>)}</ul>
        </>}
        <p>This change was adopted. Acknowledging dismisses this report. Future changes still need their own checks.</p>
      </details>
      {canManage ? <button className="btn btn-secondary" type="button" disabled={busy} onClick={() => onAcknowledge(report.id)}>Acknowledge changes</button>
        : <p>An administrator can acknowledge these changes.</p>}
    </section>)}
  </div>;
}

/** Uses the shell's normal bearer/session, CSRF and permission enforcement. */
export function CatalogueReportBanner() {
  const gateway = useGateway();
  const um = useUserManagement();
  if (!gateway.ready || (um !== null && (!samePrincipal(um.principal, um.me) || !um.can('catalogue.read')))) return null;
  // A different reader or set of grants must not inherit a report or an in-flight acknowledgement.
  return <CatalogueReports key={um?.grants} canManage={um === null || um.canInstallWide('catalogue.manage')} />;
}

function CatalogueReports({ canManage }: { readonly canManage: boolean }) {
  const gateway = useGateway();
  const [reports, setReports] = useState<readonly CatalogueUpgradeReport[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void gateway.request({ url: '/control/catalogue/reports', method: 'GET', headers: {} }).then((body) => {
      if (active) setReports(parseCatalogueReports((body as { reports: unknown }).reports));
    }).catch((failure: unknown) => {
      if (failure instanceof HttpError && failure.status === 404) return;
      if (active) setError('Catalogue change reports could not be loaded. Reload to try again.');
    });
    return () => { active = false; };
  }, [gateway.request]);
  const acknowledge = async (id: string) => {
    setBusy(true);
    setError('');
    try {
      const body = await gateway.request({ url: `/control/catalogue/reports/${encodeURIComponent(id)}/acknowledge`, method: 'POST', headers: {} });
      setReports(parseCatalogueReports((body as { reports: unknown }).reports));
    } catch { setError('Catalogue changes were not acknowledged. Check your permissions and connection, then try again.'); }
    finally { setBusy(false); }
  };
  return <CatalogueReportBannerView reports={reports} error={error} busy={busy} canManage={canManage} onAcknowledge={(id) => void acknowledge(id)} />;
}
