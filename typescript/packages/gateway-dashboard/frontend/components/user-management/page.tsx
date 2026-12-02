import { useRouter } from 'next/router';
import type { ReactNode } from 'react';
import { Empty, PageHead } from '../common.js';
import { useGateway } from '../gateway.js';

/**
 * A user-management page. On a gateway without user management (the Python
 * and Rust gateways, which serve the same export) it says so and nothing else
 * loads.
 */
export function UserManagementPage({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  const { userManagement } = useGateway();
  if (userManagement === null) {
    return (
      <div id={`page-${id}`} className="page">
        <PageHead title={title}>This page needs user management.</PageHead>
        <div className="card">
          <Empty title="This gateway has no user management">Sign-in, people and workspaces come with the TypeScript gateway.</Empty>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}

/** The query string as a page's state: detail views and tabs survive a reload and can be linked. */
export function useQueryState(): { get(name: string): string; set(changes: Readonly<Record<string, string>>): void } {
  const router = useRouter();
  return {
    get: (name) => (typeof router.query[name] === 'string' ? (router.query[name] as string) : ''),
    set(changes) {
      const next: Record<string, string | string[] | undefined> = { ...router.query, ...changes };
      for (const key of Object.keys(next)) if (!next[key]) delete next[key];
      void router.replace({ pathname: router.pathname, query: next }, undefined, { shallow: true });
    },
  };
}

/** Tabs whose selection is a query parameter. */
export function QueryTabs({ tabs, param = 'tab' }: { tabs: readonly { readonly id: string; readonly label: string; readonly content: () => ReactNode }[]; param?: string }) {
  const query = useQueryState();
  const active = tabs.find((tab) => tab.id === query.get(param)) ?? tabs[0];
  return (
    <>
      <div className="tab-bar page-tabs" role="tablist">
        {tabs.map((tab) => (
          <button
            type="button"
            role="tab"
            key={tab.id}
            id={`tab-${tab.id}`}
            aria-selected={tab === active}
            aria-controls={`panel-${tab.id}`}
            className={`tab ${tab === active ? 'active' : ''}`}
            onClick={() => query.set({ [param]: tab.id === tabs[0]?.id ? '' : tab.id })}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {active !== undefined && (
        <div role="tabpanel" id={`panel-${active.id}`} aria-labelledby={`tab-${active.id}`}>
          {active.content()}
        </div>
      )}
    </>
  );
}
