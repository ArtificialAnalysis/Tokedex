# User management: Workspaces & Policies

The self-hosted gateway has people, roles, workspaces and policies
built in. Whenever it runs from its store (no `--config`), user management is
on: people sign in to the dashboard with a password or through your identity
provider, keys are minted by the people and automation that need them, and
what a key may do follows from the workspace it lives in and the policy above
it. There is no flag to turn it on or off.

A gateway started with `--config` (declarative mode) has no control plane,
dashboard or user management. It authenticates `/v1` with the master key and
the [declarative API keys](../virtual-keys.md) its file carries.

Nothing ships pre-configured: no people, no organisation records, no identity
providers and no demo files. What every install has from the start are
product defaults held as code constants: the Default workspace, three key
templates and the default sign-in settings, all described below.

The token format, the secret-scanner rules and the leak-report endpoint are in
[access-keys.md](./access-keys.md).

## 1. The model

### 1.1 The organisation and its workspaces

An install is one organisation: a flat set of **workspaces**. A workspace is
where keys live and where the rules for those keys are written. Give each one a
purpose, which the dashboard shows beside its name and uses to fill in the new
workspace's form; every kind is still called a workspace:

| Purpose | For |
| --- | --- |
| `project` | A project or piece of work: its own keys, budget and limits. |
| `team` | A team inside the organisation. |
| `app` | One application or service. |
| `environment` | A deployment environment, such as staging. |
| `sandbox` | Experiments. |

A workspace has a `slug` (1 to 40 lower-case letters, digits and hyphens),
set when it is created and never changed, and unique across every workspace
ever created, archived ones included, so a slug is never reused. A `PATCH`
that names another slug is refused; rename the workspace instead. It also has
a `name` of up to 64 characters, up to 16 `tags`, and a status:

- **active**: its keys work.
- **paused**: its API keys stop working and no key is created or rotated
  in it. Its admin keys keep reading and revoking, which is how a paused
  workspace is cleaned up. Pause with `POST /control/v1/workspaces/:id/pause`
  and resume with `…/resume`. A pause can carry a reason
  (`{"reason": "security review"}`) that its viewers see. Resuming restores
  everything as it was.
- **archived**: refused while the workspace still holds an unrevoked API
  key. Archiving revokes the workspace's admin keys, removes every role held
  in it, those an identity provider granted included, revokes the pending
  invites into it, and clears its identity-provider bindings, so no sign-in
  grants those roles again. Nobody can be given a role in an archived
  workspace (409 `workspace_archived`, or 400 `unknown_workspace` for a
  workspace that does not exist), and an invite into one is refused as
  revoked. An archived workspace can be restored. It comes back with no
  roles, no pending invites and no bindings, and its revoked keys stay
  revoked.

### 1.2 The Default workspace

Every install has a workspace with id `ws_default` and slug `default`, whether
or not anyone has written to it. Its name is "Default" until someone renames
it. A key minted without naming a workspace lands there. It cannot be archived
and keeps its slug.

### 1.3 Roles

A person holds at most one **org role** that counts (the highest wins) and,
in any number of workspaces, a **workspace role**. Every person also reads the
catalogue.

| Org role | What it gives |
| --- | --- |
| Owner | Everything, including the sign-in settings, signing everyone out, and turning on someone's emergency sign-in. |
| Admin | Everything except the sign-in settings; admin of every workspace. |
| Viewer | Reads every workspace, key, budget, spend and usage report, the people directory, prices, gateway status and the audit log. No captured prompts or responses, no credentials. Uses the playground (§7.1). |
| Member | The models and the playground; everything else comes from workspace roles. |

Owners and Admins hold keys in every workspace. Owners, Admins and Viewers
see every amount; a Member sees the amounts of the workspaces they hold a role
in, never the organisation's total. Viewers and Members can also manage their
own personal access tokens (§10.2).

| Workspace role | What it gives, in that workspace |
| --- | --- |
| Admin | Its people (invite, assign and remove workspace roles) and their budgets there, and budgets on models there (§7), its keys and admin keys, its own rules, and reads of its spend, usage and budgets. Binds identity-provider groups to its roles unless the organisation locked bindings (§5.5). |
| Developer | Their own keys, held to the workspace's policy (§6.2), and reads of the workspace, its budgets, and their own keys' spend, budgets and usage. |
| Viewer | Read-only: the workspace, its keys, spend, usage, budgets and policy. |

Workspace admins and viewers hold `audit.read` in their workspace, but the
audit log (`GET /control/v1/events`) is served only to install-wide readers
for now, so they read no audit events, and the dashboard shows them no Audit
log and no link into it.

Where spend alerts are sent beyond the inbox (§7.2) is the organisation's to
decide. It needs `settings.manage` with `spend.read` and `budgets.read`, all
install-wide, which org Owners and Admins (and the master key) hold, and a
dashboard session: never an admin key or a personal access token.

The playground's key is made in the selected workspace (§7.1), so it needs a
role that may hold keys there: an org Owner or Admin, or that workspace's
admin or developer. An org Viewer or Member with no such role, and a workspace
viewer, cannot use it there and spend nothing; the dashboard says why rather
than offering to try again. For a reader who spends nothing anywhere, use an
admin key with the `viewer`, `auditor` or `finance` preset (§10.1); a person
whose only role is a workspace viewer's spends nothing either, but reads only
that workspace. A role in an archived workspace gives
nothing. A workspace role can end at a set time (the assignment's
`expiresAt`, an invite's `accessEndsAt`), which is how a contractor's last
day is recorded (§4.4), and whoever may change that role may move its end,
though no one may give themselves a role that outlasts the roles that let them
give it (§2). When it ends, their personal keys in that workspace end with it, and so
do the admin keys whose secret they hold and whose permissions they then no
longer all hold (§10.1); the workspace API keys they made keep working
(§1.4).

Who may hold usable keys of their own in a workspace: an org Owner or Admin,
and that workspace's admins and developers. A workspace viewer never does.

### 1.4 Keys

Every key the gateway issues is in the checksummed format of
[access-keys.md](./access-keys.md). An **API key** (`tokedex_ik_…`) calls
`/v1`. An **admin key** (a management key, `tokedex_mk_`) calls the control plane
(§10).

An API key (`tokedex_ik_…`) is one of two kinds:

- **Personal**: held by one person, for their own tools. Only that person ever
  sees its secret. Someone else can create one for them only as a secretless
  offer, which the holder picks up from their own session
  (`POST /control/v1/inference-keys/:keyId/pickup`). A personal key stops
  working while its holder has no role that lets them hold keys in its
  workspace, and ends when the role that let them does.
- **Workspace**: owned by a workspace, for an app or service. It keeps working
  when people leave or their roles end, whoever made it. A workspace key can
  carry a "Held by" note for a person who carries it without signing in.

A key is clamped on mint to what the workspace's policy allows (its models,
its expiry and its rate), and each clamp is reported back as an adjustment
("expiry 1 year → 90 days"); `POST /control/v1/workspaces/:id/key-preview`
shows the clamps and the mint body before anything is minted. The preview is
authorized as that mint is, so a developer previews their own key, and a
caller the mint would turn away gets the mint's 403. A key the mint refuses
gets 200 with `allowed: false` and the mint's own refusal
(`{ code, message, param? }`), whether the workspace's policy or a per-person
cap (below) refuses it, or the key itself: a rate above 1,000,000, or a model
list that is empty, repeats a model or names one the gateway does not serve. A later change to a key's
models or rate that goes above the policy is refused (`exceeds_policy`) rather
than clamped. A key stays in the workspace it was minted in: a `PATCH` that
names an `owner` is refused, and only a transfer (§9) changes who holds it.
Every key records what authorized it (the template, the
policy revisions in force and the role it was minted under), which
`GET /control/v1/workspaces/:id/keys/:keyId/provenance` shows.

A person holds at most 100 API keys of their own (and 10 personal access
tokens, §10.2). Someone who is neither an org Owner or Admin nor a workspace
admin of any workspace mints their own keys only as a developer, and mints
none once they hold 25; a workspace admin
anywhere is held to the 100 alone, whatever they also develop in. Someone
minting a key for another person is held to the 100 only. Revoked and expired
keys don't count; disabled keys and offers awaiting pickup do, in every
workspace, and so do live playground keys. The caps apply when a key is
created, and the key preview refuses a key past either one exactly as the mint
does (`permission_denied`, "…; revoke one first").

`GET /control/v1/inference-keys` (and `/management-keys`) filter with
`status` (a comma list), `owner` and `heldBy` (`self` or a person's id;
`heldBy` is whose session the current secret was shown to, not the "Held by"
note), `workspaceId`, `tag`, `q` (a name, or the start of a key id),
`expiring` and `idle` (windows such as `7d` or `12h`, at most `366d`; a key
never used counts as idle), `includePlayground`, and, for API keys,
`outsideLimits=true` (keys that outlive their workspace's
`maxKeyLifetimeDays`, the Overview's figure). A cursor is refused under other
filters (`invalid_cursor`).

### 1.5 Key templates

Three templates are built in. They have fixed ids, every install has them, and
they cannot be edited. A template fills the mint form; everything it sets stays
editable (its budget only by an org Owner or Admin), and the workspace's
policy still applies.

| Template | Kind | Lifetime | Budget | Rate |
| --- | --- | --- | --- | --- |
| Coding agent | Personal | 30 days | $500 a month | — |
| Production service | Workspace | Never expires | — | 600 requests a minute |
| Contractor | Workspace, with a "Held by" note | 30 days | $500 in total | — |

A key minted from a template (`"extension": {"templateId": "coding-agent"}`,
by id or slug) is given the template's budget as its own, in the same commit
as the key, whoever mints it. As given, it stacks with every budget the policy
sets, replaces no per-key default until an org Owner or Admin raises it (§7),
and refuses calls to a model with no price. Only an org Owner or Admin
(install-wide `budgets.manage`) changes or removes it: in the dashboard's key
drawer, as the key is minted or later on its Budget tab, or with `PATCH` or
`DELETE /control/v1/budgets/:id`; everyone else is shown the budget their key
gets. After the mint, the key's holder and its workspace's admins and viewers
can read it, in the key drawer's Budget tab or through the budgets routes
(§7), but not change or remove it. The dashboard's one-click first key
(**Use with Claude Code**) calls every model and takes the Coding agent
template's budget and lifetime, 30 days as seeded; a key no one holds gets 30
days. Home's quick-start key calls every model and expires in 30 days. The
workspace's policy or the holder's access end can make either expire sooner.
A key from the create-key drawer defaults to every model and no expiry. A key minted without a
template, as one whose every field was chosen by hand is, gets no budget from
the mint, so set `keyBudgetDefault` (§6.4) to cap every key.
`GET /control/v1/templates` lists the templates and how many live keys used
each.

A key's own budget ends with the key. Whatever revokes or purges the key (its
revoke route, a leak report, offboarding, a purge) removes that budget, in
every window, in the same commit; the spend it counted stays (§7). The audit
log records the budget on the key's creation (`inference_key.create`, with
`budgetLimit` among its changed fields), every later change on the budget
itself, and its end on the revoke route, whose `inference_key.revoke` then
lists `budgetLimit` too. No separate budget event is written, so an end by
another path is recorded only as that path's revocation.

## 2. What the dashboard shows

The sidebar's **Workspaces** entry is where keys live, at every stage. The
dashboard discloses features as an install grows, so a solo install never
meets team vocabulary (roles, policies, single sign-on):

| Stage | When | What it shows |
| --- | --- | --- |
| Solo | One person (or only the master key) and only the Default workspace | The Default workspace's keys, with a first-key prompt, **New workspace** and **Spend** (spend by key or model, §8). No role, policy or organisation words. |
| Multi | Still one person, and a second workspace exists | The switcher, each workspace's overview, keys, settings, spend and pause. The organisation's defaults are named "Key defaults & limits". |
| Team | A second active person, a pending invite, or a running identity provider | People, invites, roles and Policies. The single sign-on pages appear once a provider is running (§5.1). |
| Scoped | A person whose org role is Member, or who has none | Only the workspaces they hold roles in, locked to one when there is one. |

**New workspace** asks what the workspace is for (project, team, app,
environment or sandbox) at every stage, and fills in what that kind usually
needs (a sandbox: cheap models, 7-day keys and $20 a month). A sandbox's
cheap models are the ids keys name whose every deployment the price list
prices free or under $1 per million input tokens (`GET /control/v1/pricing`
names each model's deployments in `models`); without the price list none is
ticked, never every model.

**Invite teammate** is one click from Home at every stage, for whoever may
invite (`invites.create`): a card there offers it, with **Manage people** once
there is a team. It is also on the **Members** page, which invites into the
workspace it is narrowed to. No workspace has to
be made first: while the Default workspace is the only one, the drawer says the
invitee joins it. The role it starts on is Developer, who holds keys of their
own and has no say over anyone else's. On the master key's session while
nobody has an account, the drawer first asks for the master key's own account
(§3), the Owner, then goes on to the invite as that account: an invitee who
accepted first would leave an install with people and no Owner, and the master
key's sessions short. The link it shows is flagged when its host is a loopback
name, which only the inviter's machine opens (`TOKEDEX_PUBLIC_URL`, §4.5).

Keys say which workspace they live in. The create-key drawer names where a new
API key lands when it does not ask, a key's drawer has a **Workspace** row, and
key lists have a **Workspace** column once there is more than one workspace.
To whoever manages them (credential readers, and holders of
`catalogue.manage`), the Providers and Models pages say they are shared by
every workspace. A reader of the selected workspace without those sees both
read-only for that workspace: each provider connected, not configured or off
there, from its availability (§6.5), never a credential name or source; and the
models its keys can call, with no change controls. The Default workspace's
Settings offers **Pause** as any workspace's does, and says why it is never
archived in place of the Archive switch.

A workspace's pages (Spend & budgets, API keys, Settings, Members narrowed to
it), and the buttons on them, are shown by what the reader may do in that workspace,
which its view (`GET /control/v1/workspaces/:id`) answers in `access`:
`mintKeys` (the workspace's own keys, and anyone's there), `mintOwnKeys`
(keys of their own there), `readKeys` (every key, not only their own),
`readPeople`, `invite`, `readSpend` (spend there, which for a developer is
their own keys'), `readWorkspaceSpend` (the workspace's own spend, which a
developer does not read), `editRules`, `editBindings`, `manage` (the
organisation's own). A role in one workspace offers nothing in another, and a viewer
reads without changing anything. A key opens with its actions only for
whoever may change that key (a developer, the keys they hold), and only the
person who holds a personal key rotates it. On an API key's **Budget** tab,
whoever holds `budgets.manage` and `budgets.read` install-wide (an org Owner
or Admin, the master key, or an admin key granted both there) also sets the
key's own budgets: a budget in a window it has none in, a new limit, **Reset
spend** (a credit of what the window has counted, §7) and removal, each with
Copy as curl. Everyone else reads the meter.

The **API keys** page (`/api-keys/`) filters a workspace's keys: **Unused 30 days**
(a key never used counts), **Expiring in 7 days**, and, where the
workspace's policy limits how long a key lives, **Outside the policy**
(**Outside the limits** on a solo install: keys that expire later than it
allows, or never). **Mine** is the signed-in person's own keys. **Held by**
picks keys whose secret was shown to a person's session, and is offered at
the team stage where the reader may read the workspace's people
(`readPeople`). A developer's page lists only their own keys already. With
**All workspaces** selected, the API keys page, every workspace's keys, has the same filters except
Outside, with **Held by** for a reader of everyone (install-wide
`users.read`). The filters are in the address, so a filtered list can be
linked.

In **Members**, a person's drawer offers what `GET /control/v1/users/:userId`
(and each row of `GET /control/v1/users`) says the reader may do to them.
`manageable` offers renaming, disabling and enabling them; `signInManageable`
offers, besides, a reset link, ending their sessions, unlinking their
identities and offboarding them. Those act on the person everywhere, so a
workspace admin never may (they change only the person's role in their
workspace), and acting on someone needs every grant they hold, so an org
Admin may not act on an Owner. The second set needs a signed-in session (a
person's, or the master key's), so someone signed in to the dashboard with an
admin key never gets it, and gets neither on someone who holds administrative
authority (an Owner, Admin or workspace admin), whom only such a session acts
on. A person still unlinks their own identities, except an authoritative
provider's (§5.1).

Both answers, and which roles the Members page offers to change in a workspace
(below), are read again when the reader's own roles change: the dashboard
reads who is signed in again whenever its tab is focused, and once their
grants differ it offers nothing from the workspace's, its members' or the
person's earlier view until a new one is read. A view whose read fails says
so, with a retry, instead of keeping what an earlier read offered.

**Members**, narrowed to a workspace, and the Access tab of a person's drawer, show
when each workspace role ends. **Change** sets a new end (never, in 7 or 30
days, or on a day, from 00:00 UTC) wherever the person's view says the
reader may. Each role assignment in `GET /control/v1/users/:userId` (and
each row of `GET /control/v1/users`) carries `changeable`, which is what
`PUT …/role-assignments` would allow when it names that role's place and
keeps the person's other roles there as the reader is shown them:
`users.manage` over the person and the role's workspace, every grant the
role confers, and a signed-in session when the person or the role holds
administrative authority. That write replaces every role its caller manages
in the place and takes no past end back, so `changeable` is also false where
it would remove a role there the reader is not shown, or a role there that
has ended which the reader could not remove. It is never true for an
identity provider's role, nor for a role given by hand beside a provider's
grant of the same role in the same workspace: the route finds a role by what
it is and where, so a new end that matches the provider's would leave the
one given by hand as it was. Nobody is offered a change to their own roles.
The route lets someone end their own role sooner or add one within what they
hold, and refuses with `grant_not_permitted` any role of their own that lasts
longer than the roles covering it. So a recorded end binds its holder until
someone else moves it, though it does not limit what they give others before it.
The dialog says what the new end does to that one role. The person's own
keys in that workspace work while any role that allows them runs (an Admin
or Developer role there, or an org Owner or Admin role), so an earlier end
stops them then only if no other such role lasts longer; the dialog names
the one that does when the reader is shown it, and a reader who is not shown
org roles is told one could. A later end does not lengthen keys made while
it had an end. A role that has already ended is given a new end only from
the person's drawer, by whoever may change it there (an org Owner or Admin,
or a key on someone without administrative authority): a workspace admin no
longer reaches someone whose role there has ended. Saving a change also
clears that person's other roles in the same place that have already ended,
where the reader manages them, except one an identity provider still grants
there, which the provider's grant keeps.

The Members page, narrowed to a workspace, also changes a member's role there and removes them, and the
drawer's Access tab saves the person's org role and their role in each
workspace. Each sends a change that names the places it touches (`places`):
the route replaces the roles the reader manages there and leaves every other
place as it is. In those places it sends every role the reader manages, as
it stands, with the change in place. A new role on the Members page takes the
place of the role the row shows and keeps its end, and any other role of
theirs there that ranks above it goes, so a demotion holds; **Remove** takes
away each of their roles there given by hand. The Access tab starts from the
highest org role given by hand that was running when it read the person, and
the highest role in each workspace given by hand, changes those in place in
the same way, takes a workspace away with each of their roles there given by
hand, and gives a workspace it adds the end it was given; an identity
provider's roles are listed beside them. In the places a change names, a
second role that ranks below the new one, and an identity provider's roles,
whether or not the provider syncs them at sign-in, go as they stand; two
roles that end up the same in one place go as one, with the later end. A
role there that has already ended is left out, which clears it, and
**Remove** and the Access tab say which they clear; a workspace's role that
has ended takes no other role until it is given a new end.

The Members page offers a change only where it offers **Change** on that role
(`changeable`). The Access tab is editable only to an install-wide holder of
`users.manage`, `workspaces.manage` and `users.read`, and offers a change to
a role it starts from only where that role is `changeable`. The route finds
a role by what it is and where, and skips one whose end it already holds
there whoever gave it, so a provider's grant of the same role in the same
place would keep one given by hand that a change takes away, and would be
taken for one given by hand where the provider's grant is the only running
one there, or the only one with the end the change gives it: the Access tab
saves none of these, and says why. It saves at most what the route takes in
one write, 64 places (the organisation and each workspace it changes), 64
roles to keep there and 256 they hold there now, and otherwise asks for the
save in parts. Each reads the person again before it saves, refuses when the
role it changes, what the Access tab started from, or any role in a place it
changes has changed since the page was read, and sends the roles it read in
those places (`expected`), so the route refuses it with `write_conflict` if
they change between that read and the write.

A person's own new key, from Home's **Quick start**, **Use with Claude Code** or Account →
**Create a key**, goes in a workspace where they may hold keys of their own:
the one workspace they work in; else, for someone who works only inside
workspaces, the one they last opened, when they may mint there; else, for an
org Owner or Admin, who may mint in every workspace, the Default workspace; else the one
workspace where they may. Someone who may mint in several, none of them
those, is asked which. A key is never sent to a workspace where its person
holds no role that lets them hold it, where it would be refused.

**All workspaces** lists the open workspaces; its **Archived** choice lists
the archived ones to whoever reads every workspace. A link to an archived
workspace opens it, so an org Owner or Admin can restore it from its Policy
tab. Archiving the only workspace besides the Default workspace takes a one-person install
back to the solo stage, whose page offers **Archived workspaces** while there
is one; the archived workspace's link still opens it, and it is restored from
its Settings tab.

**Copy as curl**, beside a change, gives the same request as a script, with
the admin key read from `$TOKEDEX_ADMIN_KEY`. A change only a signed-in
session may make offers none, since no key, the master key included, may
make it: the sign-in settings, identity-provider groups, offboarding, reset
links, signing people out, a person's access token (made or rotated only in
their own session), and anything that hands out or acts on administrative
authority (an Owner, Admin or workspace admin). A person's own API key is
made or rotated only by that person, so its command works with their own
access token, which acts as them, and with no other key.

A refused change says why in plain words where the gateway's reason is one of
its generic ones (no permission here, a person you may not act on, a session
needed, not found), and keeps the gateway's own sentence where it already
says something specific, such as a key cap or a paused workspace. A reply
that is not the gateway's, such as a proxy's error page, gives its HTTP
status.

**Alerts** is shown to anyone who reads budgets (`budgets.read`). It is the
inbox of the budget alerts the reader may see (§7.2), with **View spend** and
**Mark read** on each one. Its sidebar entry has a badge with the number of
unread alerts (`99+` past 99). The badge is refreshed when the dashboard opens
or regains focus, and every minute while it is visible, and an open inbox is
read again with it, so it lists what the badge counts. A refresh never counts
as activity, so a dashboard left open still signs out when idle (§4.2). Owners
and Admins also get a **Delivery** tab there: under **Connections**, the
email and Slack connections that also send alerts on (alert channels, §7.2),
and under **Settings**, the mail server the gateway runs with, read-only, and
the Slack app Slack connections pick their Slack channel through, connected
while creating the first Slack connection that uses it.

## 3. First run and the master key

The master key opens the control plane and the dashboard. It is not accepted
on `/v1`, which takes API keys (`tokedex_ik_…`). An inference request with the
master key gets 401: `the master key is not accepted on /v1; mint an inference key (POST /control/v1/inference-keys or the dashboard)`.

A store-mode gateway refuses to start when `TOKEDEX_MASTER_KEY` begins with a
reserved token prefix; see [the master-key format rule](./access-keys.md#13-the-master-key).

On a new install, sign in to the dashboard with the master key. Until the
first account exists, the sign-in page is the master key: **Continue with
master key** opens the dashboard directly, and no account is required. Its
**Where do I find it?** tip names where each install keeps the key. The
password form is not shown, since nobody can use it yet; identity provider
buttons stay usable, since a provider that makes accounts at sign-in (§5.3) can
make the first person. To make an account, choose **Create account** in the
dashboard's banner or on the **Account** page: a name, an email and a password
make the first person, who is an Owner, and the master key's session becomes
theirs. With an identity provider configured (§5), the first account can be
made through it instead. The address of an account made with a password is not
verified: only an identity provider proves an address.

The master key is the gateway's administrator credential, not a person: what
is done with it is recorded as the master key. User accounts sign in as
themselves, with their own keys and only the access their roles give. The
dashboard says **Using master key** in a banner for as long as a master-key
session lasts.

Once an account exists, the master key is for recovery: a master-key session
ends after 15 minutes idle or 1 hour in all, and is for issuing a reset link,
offboarding, or fixing sign-in. Keep the key offline. The first account has
**emergency sign-in** turned on (`breakGlass`): its password keeps working even
when single sign-on is required (§5.7). If no Owner role is live any more (the
last Owner was offboarded, which only the master key can do, or the last Owner
role reached its end date), the master-key session's banner and its
**Account** page offer **Create account** again, to make a new first Owner,
with a password or through an identity provider. A lapsed Owner stays on file, holding a role that grants
nothing. It is not a first run:
everyone else, their keys and the workspaces stay, and the master key stays
for recovery while any active account remains.

A script holding the master key as a bearer can still call the control plane,
but it cannot create the first account: that is the master key's own dashboard
session only. Inviting someone from that session before any account exists
asks for this account first (§2).

## 4. Signing in

### 4.1 Passwords and the pepper

Passwords are at least 8 characters (the owner can raise the minimum to 64)
and at most 256, with no composition rules and no expiry; a short list of
common passwords is refused, as are runs like `12345678`, and passwords that
contain the person's name, their email name or the product name. They are hashed with scrypt at 64 MiB per
hash, after being keyed with a **pepper**: an HMAC key kept apart from the
store, so a copy of the store alone cannot be used to test guesses.

A refused password is 400 `weak_password`, naming the field it is about
(`param`), with one sentence: what is wrong, then, unless the password is past
the maximum, that a few unrelated words make a strong one. Only the first
problem is named. The dashboard states every rule under each new-password field
before anything is typed, counts a password still short of the minimum as the
gateway counts it (code points after NFKC), and shows a refusal under its
field. A wrong current password, when someone changes their own, is 400
`current_password_incorrect` (`param: currentPassword`), not 401: the session
that sent it is still good, and a client reads a 401 as its session ending. It
is throttled as a failed sign-in is.

The pepper is `TOKEDEX_PASSWORD_PEPPER` (64 lower-case hex characters, or
`<version>:<hex>` entries separated by commas), or, when that is unset,
`password-pepper.key` in the auth directory beside the verifier root
(`~/.tokedex/auth`, or `TOKEDEX_VERIFIER_ROOT_DIR`), which the gateway
creates `0600` in a `0700` directory. To rotate it, add a higher version: new
hashes use the highest, every listed version still verifies, and each person
moves to the new one at their next sign-in. A gateway that finds passwords in
the store but no pepper refuses to start rather than make every password
wrong; restore the file, or set the variable to the pepper they were made with.

The access store keeps a check value for each pepper version (an HMAC of a
fixed label, never the pepper itself), so every replica sharing it is held to
one pepper. The first replica to start records its pepper for each version it
holds, and then:

- once the store holds any password, a replica whose pepper differs from the
  one the store records for a version it holds refuses to start, and changes
  nothing in the store;
- before anyone has a password, the replica that starts last takes the pepper
  over, with a warning, and a replica still serving with the other key answers
  every password sign-in, and every password it would set (a reset link, an
  invite, a change), with 503 `pepper_mismatch`, never a wrong-password
  refusal, until it is restarted with the pepper the others use;
- the pepper is fixed from the moment a replica starts setting the first
  password, before it is stored: a replica that starts with another pepper
  after that is refused, and a password is only ever made under the pepper
  the store records. It stays fixed if that password is then never stored
  (its write fails, say), so a pepper changed after that goes under a new
  version, as one lost for good does (below);
- a replica without a version that passwords are hashed under (a rotation
  rolled out to some replicas first) starts, and warns that those people
  cannot sign in by password on it.

If the pepper is lost for good, replace it under a new, higher version: set
`TOKEDEX_PASSWORD_PEPPER` to `2:` followed by 64 new hex characters
(`openssl rand -hex 32`), or one above the highest version it had if it was
rotated. A new version-1 pepper is refused, since the store remembers the lost
one. Every password made under the lost pepper then stops working, and each
person needs a reset link (§4.4) from the master key's session.

### 4.2 Sessions

A dashboard session is a cookie. The default settings end one after 480
minutes idle or 168 hours in all. An Owner changes them under the sign-in
settings (`PUT /control/v1/identity-settings`):

| Setting | Default | Range |
| --- | --- | --- |
| `passwordLogin` | `true` | |
| `ssoRequired` | `false` | §5.7 |
| `minPasswordLength` | 8 | 8 to 64 |
| `sessionIdleMinutes` | 480 | 15 to 1440 |
| `sessionAbsoluteHours` | 168 | 1 to 720 |
| `allowLocalPasswordForSsoUsers` | `false` | §5.3 |

A person holds at most 20 sessions; a new one ends the oldest. People see and
end their own sessions; an administrator can end anyone's, one at a time or all
at once, from a stepped-up session (§4.3, never a key), and an Owner can sign
everyone out. Signing someone out everywhere, setting their password or
signing everyone out also ends their personal access tokens, but not their
other keys (§10.2). Disabling a person, offboarding them, signing them out
everywhere or setting their password ends their sessions at once, and the
sign-ins still under way: a password sign-in or step-up that checked the
password, or that one of those sessions asked for, before that change
committed is refused (401 `invalid_credentials`) rather than given a session,
and a single sign-on lands on `/#auth_error=sso_failed`. A single sign-on
reads the person again from the store before it signs them in, and so does a
password sign-in that moves their password to a new pepper (§4.1). A change
committed before that read is judged there instead: a disable or offboarding
still refuses the sign-in (a single sign-on lands on
`/#auth_error=user_disabled`), a new password still refuses one that checked
the old password, and a sign-out everywhere lets it in, as it would a sign-in
started after it. So a replica a poll behind the change (§11) does not refuse
those sign-ins either. A change one of those sessions had already sent, a
password change or a new access token among them, is authorized again before
it is written (§11) and refused with 401. So a reset also ends an attempt
with a stolen password that was in flight, and a change proved with the old
password never overwrites the new one. Rotating the master key, or restarting
with a different one, ends every master-key session.

Password guessing is slowed, never locked out: after three failures for one
account from one client, each further attempt waits longer (up to a minute);
more than 20 failures an hour against one account, from anywhere, add two
seconds to attempts from unrecognised devices; and one address gets 30
password attempts per 10 minutes on each replica. A successful sign-in marks
the browser as a known device, which skips the shared limits, so a stranger
cannot keep the owner out.

### 4.3 Confirm it's you

In a person's or the master key's dashboard session, changes that hand out or
touch administrative authority need a recent sign-in: within the last 10
minutes. The dashboard asks "Confirm it's you": a person re-enters their
password or signs in again through their identity provider; a master-key
session pastes the key again. Among the actions that need it: minting admin
keys and personal access tokens, offboarding, issuing a reset link, changing
the sign-in settings, binding identity-provider groups, applying a policy file,
and assigning or inviting into an admin-grade role.

A sign-in or a confirmation through an identity provider counts from the ID
token's `auth_time`, when the person last signed in at the provider, capped at
now. So one login at the provider whose token carries `auth_time` approves at
most one staged change, whichever session it reaches. With
`stepUp: accept_fresh_login`, a confirmation whose token has none counts from
when it completes, so each one can approve another. A provider that still holds
a session can sign a person in again without a password, so the gateway
session's own start does not count. A sign-in whose token carries no `auth_time`
is not recent, and a sign-in whose `auth_time` is more than 120 seconds ahead of
the gateway's clock counts as none. "Confirm it's you" through a provider asks
for a new login (`prompt=login`), and an `auth_time` more than 120 seconds before
the round trip began, or more than 120 seconds ahead of the gateway's clock, is
refused under either `stepUp` setting (§5.1).

A key has no person to ask, so a bearer key is not asked. But an action whose
target is admin-grade (assigning or inviting into an admin-grade role, or
disabling, enabling or editing a person who holds one) is refused outright to a
key, or a session a key was exchanged for (`session_required`), so a leaked key
cannot mint lasting administrative access.

### 4.4 Invites and reset links

`POST /control/v1/invites` invites someone into an org role or a workspace
role, which the body names as its `target`:

```
POST /control/v1/invites
{"target": {"workspaceId": "ws_…", "role": "developer", "accessEndsAt": "2099-12-31T00:00:00Z"},
 "email": "sam@example.com", "expiresInHours": 72}
```

- `target`, required: an org role, `{"role": "member"}` (`owner`, `admin`,
  `viewer` or `member`, with nothing beside it), or a role in one workspace,
  `{"workspaceId": "ws_…", "role": "developer"}` (`admin`, `developer` or
  `viewer`) and optionally `accessEndsAt`, the future ISO-8601 time the role
  ends (§1.3). Of these, an org Owner or Admin and a workspace admin are
  admin-grade. `GET /control/v1/invites/targets` lists the targets the caller
  may hand out, each entry with its `target`, a `label`, a `description` and
  whether it is `adminGrade`; send an entry's `target` as it is.
- `email`: the address the invite is for, which an admin-grade invite must
  name.
- `expiresInHours`: the link's lifetime, in whole hours. An admin-grade invite
  that leaves it out gets 24.
- `methods`: how the link may be accepted,
  `{"password": true, "providers": ["company"]}`, where `providers` lists ids
  from the providers file (§5.1). A field left out takes its default: a
  password while password sign-in is on and single sign-on is not required,
  and every configured identity provider once `TOKEDEX_PUBLIC_URL` is set.

An invite bound to an address an active account already holds would be
refused when accepted (409 `email_taken`), so it is refused when created,
naming `email`, to an inviter who reads everyone (install-wide `users.read`).
An invite that can be accepted through an identity provider is refused then
only when the account's address was proved, as accepting it would be. Anyone
else is not told whether an address has an account, and the accept is refused
instead.

An inviter can hand out only what they hold themselves, and an invite dies if
its inviter can no longer grant it when it is accepted, or if its workspace is
archived (a restore does not bring it back). An invite is valid for
72 hours by default (at most 168); one that grants admin-grade authority must
name the address it is for and expires within 24 hours. An invite into a role
that ends expires no later than that end, whatever its lifetime, and so does
one regenerated from it. The link carries its
secret in the URL fragment (`#invite=`), is shown once, and is accepted with a
password or through an identity provider the invite allows.

An administrator issues a password reset as a link
(`POST /control/v1/users/:userId/password-reset`, a stepped-up session),
valid for an hour by default, or for `expiresInMinutes` from 15 to 1440
(`{"expiresInMinutes": 240}`). On an install with one account, the master
key's session can instead set that account's password directly, sending
`{"password": "…"}` to the same route. People change their own password from
their profile.

### 4.5 The public URL, proxies and plain HTTP

| Variable | Meaning | Default |
| --- | --- | --- |
| `TOKEDEX_PUBLIC_URL` | The origin browsers use to reach the gateway, such as `https://gateway.example.com`. No path, query or fragment. The dashboard, sign-in and session cookies answer only on its host (and on loopback names while the gateway itself is bound to loopback); any other host gets a 421 page. It is also the base of invite links and of every identity provider's redirect URI, so single sign-on stays off until it is set, and of the Slack app's Redirect URL (Add to Slack, §7.2), which needs it to be `https`. | unset: only `localhost`, `127.0.0.1` and `[::1]` are answered |
| `TOKEDEX_TRUSTED_PROXIES` | IP addresses and CIDR ranges, separated by commas or spaces, of the proxies in front of the gateway. `X-Forwarded-For` is read, from the right, only when the connection comes from one of them. | unset: the socket peer is the client |
| `TOKEDEX_ALLOW_HTTP_SIGN_IN` | `1` lets password and single sign-on run when `TOKEDEX_PUBLIC_URL` is plain `http://` to a host other than this machine. | unset: refused with `insecure_transport` |

Behind a proxy that is not named in `TOKEDEX_TRUSTED_PROXIES`, every client
arrives from the proxy's private address, so the per-address sign-in limits are
switched off for such requests (with a warning) rather than putting everyone in
one bucket. Name the proxy to keep them.

## 5. Single sign-on

### 5.1 The providers file

Identity providers come from one file, named by `TOKEDEX_OIDC_PROVIDERS_FILE`
and read once at boot. No API, store record or key can add or change a
provider: who may sign in is decided by whoever controls the deployment. The
file is YAML or JSON. Any problem in it, including an unknown field, refuses
the boot with an error naming the provider and the field, because a misspelt
`allowedEmailDomains` silently dropped would turn a closed sign-up into an open
one.

The file is `{ providers: [ … ] }`, with at most 16 providers. Each provider:

| Key | Type | Default | Rule |
| --- | --- | --- | --- |
| `id` | string | required | `^[a-z0-9-]{1,32}$`, unique in the file. It names the provider in the redirect URI and in workspace bindings (§5.5), which accept the same ids. |
| `displayName` | string | required | 1 to 64 characters; the sign-in button's label. |
| `issuer` | URL | required | Exactly as the provider's tokens carry it. `https`, and never a cloud metadata, link-local or unspecified address. A private or loopback IP address needs `allowPrivateNetwork`, plain `http` needs `allowInsecureHttp`. Multi-tenant Entra issuers (`login.microsoftonline.com/common`, `/organizations`, `/consumers`) are refused: anyone in any tenant could sign in. |
| `clientId` | string | required | 1 to 256 characters. |
| `clientSecretEnv` | string | none | The name of the environment variable holding the client secret, matching `^TOKEDEX_OIDC_[A-Z0-9_]+$`, so the file cannot send another secret (such as the master key) to a token endpoint. Required unless `tokenEndpointAuth` is `none`. The variable must be set and non-empty at boot. |
| `tokenEndpointAuth` | `client_secret_basic`, `client_secret_post` or `none` | `client_secret_basic` | `none` is a public client. |
| `scopes` | list of strings | `[openid, email, profile, groups]` | 1 to 16 scopes; must include `openid`. |
| `allowedEmailDomains` | list of strings | `[]` | Up to 64 domains, compared exactly and in lower case: `example.com` does not admit `eu.example.com`. Required by `emailVerification: provider`, and by `jit: true` unless `hostedDomain` is set. |
| `hostedDomain` | string | none | When set, JIT, invite pickup at sign-in and linking through this provider admit only an ID token whose `hd` claim equals it (case-insensitive); an invite accepted from its own link, and an identity already linked, are not held to it (§5.3). The claim is Google Workspace's: `hd` names the account's organisation whatever the address's domain. On its own it is enough, `jit: true` included; with `allowedEmailDomains` set too, the address's domain must also be in that list. Trimmed and lower-cased; a blank one refuses the boot. Only Google (`https://accounts.google.com`) sends `hd`: on any other issuer the gateway boots with a warning, and nobody gets in through that provider by JIT, invite pickup at sign-in or linking unless it sends a matching `hd`. It does not vouch for an unverified address, so `emailVerification: provider` still needs `allowedEmailDomains`. |
| `emailVerification` | `claim` or `provider` | `claim` | `claim`: an address counts as proven only with `email_verified: true`. `provider`: the provider only issues addresses it verified (Entra with verified domains, which never sends the claim, and Okta's `default` authorization server, which doesn't either). |
| `jit` | boolean | `false` | Create an account on first sign-in (§5.3). Needs `groups` in `trustedClaims`, since the account's role comes from its groups. |
| `authoritative` | boolean | `true` | This provider's identities cannot be unlinked by their holder, and a sign-in through it is what keeps that person's personal access tokens working (§10.2). Leave it on for your corporate provider, so that removing someone there ends their access here. |
| `trustedClaims` | `[groups]` or `[]` | `[groups]` | Whether the gateway reads the groups claim; `groups` is the only claim it can name. A person can often edit their own profile at the provider but not their groups. `[]` reads no groups, and is refused with a non-empty `roleMapping.orgRoles` or `jit: true`. |
| `claims.groups` | claim path | `groups` | Where the groups are, as a dotted path such as `realm_access.roles`. A single string is one group; at most 500 are read. |
| `roleMapping.orgRoles` | map | `{}` | `owner`, `admin`, `viewer` and `member`, each a list of at most 100 group names or ids of 1 to 256 characters (§5.4); any other key is refused, and so are groups for `owner` without `allowSuperRole: true`. Workspace roles are not here: each workspace binds them (§5.5). |
| `roleMapping.sync` | `on_login` or `initial` | `on_login` | `on_login` replaces the roles this provider granted with what the mapping says at every sign-in; `initial` applies the mapping only when the account is created. |
| `roleMapping.allowSuperRole` | boolean | `false` | Whether the mapping may make someone an Owner. Required by any group in `orgRoles.owner`. |
| `stepUp` | `require_auth_time` or `accept_fresh_login` | `require_auth_time` | For "Confirm it's you" through this provider: `require_auth_time` accepts only an ID token whose `auth_time` shows the person actually signed in again; `accept_fresh_login` also accepts a round trip whose token has no `auth_time`, but still refuses an old one. Under either setting a sign-in or a confirmation counts from its `auth_time` (§4.3). |
| `idTokenAlgorithms` | list | `[RS256, PS256, ES256, EdDSA]` | The ID-token signature algorithms accepted, intersected with what the provider's discovery document advertises. |
| `allowInsecureHttp` | boolean | `false` | Plain `http` to a loopback issuer, for a local development provider. Never for a remote host. |
| `allowPrivateNetwork` | boolean | `false` | An issuer at a private or loopback IP address. |
| `scim.tokenEnv` | string | required | Turns on SCIM provisioning for this provider at `<TOKEDEX_PUBLIC_URL>/scim/v2/<id>` (§5.8). The name of the environment variable holding the bearer token the provider sends, matching `^TOKEDEX_OIDC_[A-Z0-9_]+$`. The variable must be set, at least 43 characters (`openssl rand -base64 32` makes one), and its token is refused if it equals `nextTokenEnv`'s, the provider's client secret, or another provider's SCIM token. |
| `scim.nextTokenEnv` | string | none | A second token accepted during a rotation (§5.8), held to the same rules. |
| `scim.linkClaim` | `sub` or `oid` | required | The ID-token claim that carries what the provider sends as a SCIM user's `externalId`: `oid` for Entra's object id (which needs the `profile` scope), or `sub` for Okta's user id, which is the token's subject. Only a signed sign-in whose claim equals a SCIM record's `externalId` joins the two; an address never does. |
| `scim.groups.key` | `displayName` or `externalId` | required | Set to take SCIM Groups from the provider (§5.8), whose pushed groups then decide its people's roles in place of their tokens' `groups` claim. The value says which attribute of a pushed group bindings name: `externalId` for Entra (the group's object id, as its tokens carry it), `displayName` for Okta, which pushes no group `externalId`. Needs `roleMapping.sync: on_login`; with `initial` the gateway refuses to start. |

Every request to a provider (discovery, the token endpoint, its keys) is held
to the same address rules, follows no redirect, and is bounded to 5 seconds and
256 KiB.

Register `<TOKEDEX_PUBLIC_URL>/auth/v1/oidc/<id>/callback` as the redirect
URI at the provider. A configured provider stays off, with a warning at boot,
until `TOKEDEX_PUBLIC_URL` is set.

`compose.yaml` and `compose.self-host.yaml` forward neither
`TOKEDEX_OIDC_PROVIDERS_FILE` nor the secret variables it names: add both to
the gateway's `environment`, and mount the file.

### 5.2 An example

```yaml
providers:
  - id: company
    displayName: Example SSO
    issuer: https://login.example.com
    clientId: tokedex-gateway
    clientSecretEnv: TOKEDEX_OIDC_COMPANY_SECRET
    allowedEmailDomains: [example.com]
    jit: true
    roleMapping:
      orgRoles:
        admin: [tokedex-admins]
        viewer: [finance]
        member: [engineering]
```

With this file, anyone at `example.com` in `engineering` gets an account as a
Member the first time they sign in; `tokedex-admins` makes someone an Admin;
and someone in none of those groups and bound to no workspace role is refused.

### 5.3 Who gets in

A sign-in through a provider is decided in this order:

1. An identity already linked to an account signs that person in, after the
   provider's roles are synchronised (§5.4). A disabled person is refused. At
   a SCIM provider (§5.8), a record still waiting for its person whose
   `externalId` equals this token's `scim.linkClaim` is bound to them in the
   same commit.
2. At a SCIM provider, an identity whose `scim.linkClaim` equals the
   `externalId` of a record bound to someone with no link at this provider is
   linked to that person, who then signs in as in step 1. A record the
   provider deactivated, or a person on hold, is refused (`user_disabled`).
3. A proven address that an account already holds is refused
   (`sso_account_exists`): an address never joins an identity to an account by
   itself. That person signs in another way and links the provider from their
   profile, which needs "Confirm it's you".
4. A pending invite for exactly that proven address is accepted, when it is
   still usable (unexpired, and no workspace it names archived), lets this
   provider accept it, grants nothing admin-grade, and the provider's domain
   rules (`allowedEmailDomains`, `hostedDomain`, whichever are set) admit it.
   A provider with neither takes up no invite this way. Any other invite is
   accepted from its link.
5. With `jit: true`, an account is made when the address is proven and
   admitted by `allowedEmailDomains` and `hostedDomain` (whichever are set),
   the groups could be read, and the mapping gives the person a role.
   Otherwise the sign-in is refused (`sso_email_unverified` for an address
   that is missing or unproven, `sso_domain_not_allowed`,
   `sso_groups_overage`, `sso_no_role`). Google's own ID tokens carry no
   groups, so JIT straight through Google ends in `sso_no_role`.
6. Without JIT, the sign-in is refused (`sso_no_account`).

Linking an identity is held to the same domain rules. Once a person has linked
one, their local password is removed, unless they have emergency sign-in or the
sign-in settings allow it (`allowLocalPasswordForSsoUsers`). An offboarded
person's identity is kept as a tombstone, so JIT cannot quietly bring them
back.

### 5.4 Org roles from groups

`roleMapping.orgRoles` maps groups to org roles. A person gets the highest org
role any of their groups maps to. Someone who matches only workspace bindings
is a Member. Someone who matches no org role and no workspace binding is
refused with `sso_no_role`.

With `sync: on_login`, each sign-in replaces exactly the roles this provider
granted with what the mapping says now, and leaves every other role alone.
Those roles are then the provider's to change: an administrator editing one is
refused (`role_managed_by_idp`). Archiving a workspace still removes those held
in it (§1.1). When the provider maps a linked person to no
role, their roles from it are removed before the sign-in is refused, so access
it withdrew is gone either way. A sync never removes the last Owner; the role
is kept and a warning logged.

Where this provider's groups decide roles (it maps an org role, an open
workspace binds one of its groups, or the person holds a role from it), a token
without the groups claim is refused (`sso_groups_missing`), and so is an Entra
token whose groups did not fit (`sso_groups_overage`). An absent claim is
unknown, not empty, so the person's roles stay as they are, but it is not taken
as proof they still belong: at a provider that sends groups only when the
`groups` scope is requested, someone removed from a group could otherwise keep
its role by leaving the scope out of the sign-in. The first refusal through each
provider logs a warning, since a claim that is misconfigured refuses everyone. A
provider that maps no groups, such as plain Google, and any provider with
`sync: initial`, signs people in without the claim.

Linking an identity, and "Confirm it's you" through one, are refused wherever a
sign-in through it would be, with these codes or `sso_no_role`, since both count
as the recent sign-in personal access tokens need. Neither changes roles: a
person whose groups now map to a lesser role keeps the one they hold until they
next sign in through the provider.

Only a provider with `allowSuperRole: true` may map groups to `owner`; a file
that maps them without it is refused at boot, since that mapping could never
take effect.

### 5.5 Binding groups to workspace roles

Workspace roles come from each workspace's own bindings, never from the file.
A binding is `{ providerId, group, role }`, with `role` one of `admin`,
`developer` and `viewer`:

```
PUT /control/v1/workspaces/:workspaceId/idp-bindings
{"bindings": [{"providerId": "company", "group": "acme-developers", "role": "developer",
               "budget": {"window": "month", "limit": "50.00"}}],
 "acknowledge": "sha256:…"}
```

- A workspace holds at most 50 bindings, each provider's group at most once.
- `providerId` names a provider the providers file configures, by §5.1's `id`
  rule, whether or not single sign-on runs (`TOKEDEX_PUBLIC_URL` may be
  unset). Any other id is refused with 400 `validation_failed`, param
  `bindings[i].providerId`; a dry run is refused the same way.
- A binding is keyed by its provider's id: a group of the same name from
  another provider grants nothing.
- A binding whose provider later leaves the file stays as written and matches
  nobody at sign-in. The dashboard marks it ("No one signs in through <id>
  here"). It can be removed, but not added again or changed (its role raised,
  say) until the provider is back. A provider added back under the same id
  brings its bindings back into effect.
- A person matching several bindings in one workspace gets the highest role.
- Binding a group hands its role to everyone the provider puts in the group, so
  the route is a stepped-up session only (never a key), the binder must hold
  every permission the role gives, and the change is always reviewed (§6.3).
- Narrowing or removing a binding takes effect at each person's next sign-in,
  or at once for the people a provider pushes with their groups (§5.8).
- `budget` is optional, and applies only at a provider that pushes its groups
  (§5.8): each person in the group gets it as their own budget in this
  workspace. It is per workspace, not an org-wide total. Its window is `day`,
  `week` or `month`; `total` is refused, because the gateway writes a group
  default again whenever someone rejoins. Raising or removing one is reviewed
  as widening.
- Org Owners and Admins may bind, and so may the workspace's admins unless the
  organisation set `lockIdpBindings` (in its policy, §6.4).

The policy file carries bindings too.

### 5.6 Test sign-in

Before relying on a mapping, an administrator with `identity.read` can run
**Test sign-in** from the dashboard: a real round trip through the provider, as
any account, that creates nothing. It shows the claims the gateway read, every
mapping rule and whether it matched, the roles it would assign, and exactly
what a real sign-in would do now (sign in a linked person, accept an invite,
create an account, or refuse with which code). The result is kept for five
minutes. `POST /control/v1/sso-providers/:providerId/check` checks the
provider's discovery document.

### 5.7 Requiring single sign-on

An Owner can set `ssoRequired`, once a provider is configured and
`TOKEDEX_PUBLIC_URL` is set. The password form is then for accounts with
emergency sign-in only, invites cannot offer a password, and an admin key can
no longer be exchanged for a session (the master key still can). Keep at least
one account with emergency sign-in (an Owner turns it on with
`PATCH /control/v1/users/:userId` and `{"breakGlass": true}`): the settings warn
when there is none, because only the master key could sign in while the
provider is down.

### 5.8 SCIM provisioning

A provider with a `scim` block (§5.1) can push its people to
`<TOKEDEX_PUBLIC_URL>/scim/v2/<id>` over SCIM 2.0, with the bearer token
`scim.tokenEnv` names; `docs-website/content/gateway/scim-provisioning.md` is
the operator's guide, with the Entra and Okta steps. The code is in
`src/access/scim/`.

- **Records.** Each pushed user is a `scim_user` record in its own `scim`
  namespace, keyed by the provider and its `externalId`, which is required,
  unique per provider and never changes. Its SCIM `id` is the record's
  (`scu_…`), not the person's.
- **Binding.** A record binds a person only on proof that they are the same
  identity: a live link at the provider and its issuer under that `externalId`
  (`sub`, or the Entra `oid` recorded on the link at sign-in). A record whose
  address someone else holds, or whose person is break-glass or already
  provisioned by another provider, waits unbound; the person's next sign-in
  through the provider binds it (§5.3). Otherwise the push creates the person
  (`via: scim`), with an unverified address that the provider's
  `allowedEmailDomains` must admit. A provider provisions at most 10,000 live
  records.
- **Ownership.** The record a token's claim names decides whose identity it
  is, on every path that signs it in or attaches it: sign-in, re-authentication,
  a link from the account page, an invite, JIT and the first account. Each
  checks while deciding and again inside its commit. A live record bound to
  another person refuses it (`sso_account_exists`); a tombstone refuses it
  (`user_disabled`), its own person's included, so a deleted identity neither
  gets a JIT account nor signs in after a local Enable until it is cleared.
  A link's recorded `oid` is set once and never replaced: a sign-in, a link or
  a re-authentication whose token carries another one is refused as a
  conflict. A record keeps the issuer it was made under, and names no
  identity of another issuer: a provider id pointed at a new issuer neither
  signs in nor binds through the old records, and pushes that meet them get
  409. When a linked person's signed sign-in proves that a record bound to
  someone else names their identity, the refusal also records the conflict on
  the record. Sign-in, re-authentication and a confirmation from the account
  page share one check: the link's `oid` first (a token carrying another one
  marks nothing), then the record, then the last-Owner waiver, judged again
  inside the sign-in's commit. On a marked record every request that says
  `active`, even repeating it, and its `DELETE` get 409, so the provider
  shows them failed rather than disabling the wrong account. The conflict
  warning is written only once the mark is stored; a failed write is
  reported as unrecorded, and the next sign-in retries it. An unverified
  address is held as a verified one is while a record manages its person,
  after the provider deleted that record, or when the provider made the
  person: no JIT account or invite is made at it, so a record whose
  `externalId` is not the link claim, a re-creation under a new one, or a
  re-push after a clear cannot leave a second account beside the one it
  manages.
- **First sign-in.** A provisioned person's first link is held to the
  provider's admission rules, as any first link is. With
  `roleMapping.sync: initial`, a person the push created gets the initial
  mapping there; one who existed before keeps what they hold. A verified ID
  token carrying the pushed address marks it verified, unless someone else
  already holds it verified.
- **Ownership of the record.** A bound person's name and address follow the
  record; renaming them in the gateway is refused (`managed_by_scim`), and so
  is turning on their emergency sign-in. Their status is active only while the
  provider says `active` and no administrator holds them: an administrator's
  Disable sets the hold, also on someone the provider already deactivated, and
  a later `active: true` does not undo it; Enable lifts it.
  Their roles still come from their groups (§5.4): at sign-in, or as the
  provider pushes them (**Groups** below). A waiting record
  that says inactive and would disable the last active Owner when their
  sign-in binds it is left waiting, and the sign-in completes
  (`last_admin_kept`). Likewise, when a record refuses the identity of the
  last active Owner (deleted, or bound to someone else), their sign-in and
  re-authentication still complete, with a `last_admin_kept` warning:
  provider data alone never locks them out. Clearing a tombstone keeps an
  administrator's hold.
- **Removal.** `active: false` disables the person: their sessions end and their
  personal keys, personal access tokens and held management keys stop.
  Workspace automation keys keep working. `DELETE` does the same and leaves
  the record as a tombstone, also for a record bound to nobody, so the same
  `externalId` is refused (409) and its identity cannot sign in. Neither
  offboards anyone; offboarding (§9) also tombstones the person's record.
  `DELETE /control/v1/sso-providers/:providerId/scim-users/:recordId`
  (`users.manage` from a recent interactive session, held to the person the
  record binds, as offboarding is) clears a tombstone
  (**Allow provisioning again** in the dashboard). The provider's next push
  then binds the record to the person again if they had signed in through it.
  Otherwise a person the provider made still holds the address, so the push
  waits; offboard such a person before clearing, and the push makes a new
  one.
- **Groups.** With `scim.groups` set, the provider also pushes SCIM Groups
  (`scim_group` records, `scg_…` ids; at most 1,000 per provider, 5,000
  members each, a larger push refused with 400 `tooMany`). Without it, `/Groups` answers 404 and discovery lists no
  Group, so nothing is stored before the cutover. A group belongs to the
  issuer that pushed it: after the provider's issuer changes, the old groups
  answer 404 and give nobody anything. A group binds by the attribute
  `scim.groups.key` names, so with `externalId` a rename never moves a
  binding to another group, and with `displayName` a rename leaves every
  binding naming the old name until it is renamed too. A rename that names
  the group's own `id` beside `displayName` is accepted.
  - Members are the provider's own records. A member it has since deleted is
    left out; anything else is refused (400 `invalidValue`) and changes
    nothing. A `PUT` replaces the members, so it must send `members` (`[]` for
    none); a `PATCH` changes the name alone.
  - Each push moves its members' roles and group default budgets in its own
    commit, and so does any change to a workspace's bindings, from its route
    or a policy file. All grants land before any withdrawal, so a push that
    hands the Owner role to someone else ends with the new holder alone.
  - Pushed groups govern a person once their record is bound to them, for
    the provider's current issuer, and not in conflict. Their sign-in then
    maps the pushed groups, not the token's. Everyone else maps their
    token's. A push that would change the groups of a record in conflict is
    refused (409) until you resolve it.
  - A change that would take the last active Owner's role keeps it
    (`last_admin_kept`), and that person can still sign in and step up.
  - The workspace's bindings mark each group the provider has not pushed
    (`pushed: false`), as after a rename at the provider, and give each pushed
    group's current name (`groupName`), so a binding that names an object id
    shows what people call the group.
- **Group default budgets.** A binding's `budget` (§5.5) becomes each member's
  `user@workspace` budget there. A person in several bound groups gets the
  most generous per window; a bound group without a budget adds none, and
  budgets in different windows each apply. The gateway raises, lowers and
  removes the budgets it set as memberships and bindings change.
  - A budget an administrator set, or changed in any field after the gateway
    set it, is theirs and wins: the groups never change or remove it.
  - Deleting a group default while the person's groups still give it writes
    it again in the same commit. To lift it, set the person's own budget.
  - The gateway writes these budgets as the provider, so a workspace admin's
    binding change reaches people outside their own reach.
- **Inventory.** `GET /control/v1/sso-providers/:providerId/scim`
  (`users.read`) lists the records waiting for their person, the removed ones,
  the people linked through the provider whom no record provisions, the
  records in conflict with the person they sign in as, and, at an `oid`
  provider, how many links have no object id yet.
- **Audit.** One request is one mutation, journaled as the provider (actor
  `identity_provider`, reason `scim_sync`; a group push as `scim_group.*`);
  a retry that changes nothing writes nothing. Disabling the last active Owner is refused (409) with nothing
  changed.
- **Replicas.** Every request reads the store first; a replica that cannot
  answers 503, and the provider retries.
- **Requests.** A body is read no further than 1 MiB. A resource id that is
  not one of the gateway's `scu_` ids is 404 before anything is journaled.
  An attribute with a control, format or line-separator character is 400
  `invalidValue`. A client whose wrong tokens spent its auth-limiter window
  gets 429 before any compare, the right token included.

## 6. Policies

### 6.1 Three layers

A key in a workspace is held to three layers, outermost first:

1. **The organisation's policy**, written by org Owners and Admins
   (`PUT /control/v1/policy`).
2. **The workspace's guardrail**, which the organisation sets for that
   workspace (`PUT /control/v1/workspaces/:id/guardrail`).
3. **The workspace's own rules**, which its admins write
   (`PUT /control/v1/workspaces/:id/rules`).

A lower layer may only tighten what is above it. A write that would loosen
anything is refused with `policy_widens_parent`, naming every path that
would. Only what a change writes is judged, and each of a workspace's
guardrail, rules and per-key default on its own: an organisation that tightens
past a workspace's existing guardrail makes that guardrail redundant, not
wrong, and so does a guardrail that tightens past the workspace's existing
rules. A workspace admin's rules change is judged against the organisation's
policy and the guardrail as they are now, and is never refused over a
guardrail they cannot change. The one exception is the organisation's own
per-key default, which `PUT /control/v1/policy` judges on every write (§6.4).

The effective policy is: for models, the models every layer lists; and for
every limit, the smallest value any layer sets. The workspace's view (`GET /control/v1/workspaces/:id`)
shows each effective value with the layer it came from.

### 6.2 Fields

Each layer is an object of these fields, all optional; a field a layer leaves
out does not restrict.

| Field | Meaning |
| --- | --- |
| `models` | 1 to 256 model ids. A key may call only models every layer lists. A key minted with models outside it keeps the allowed ones (and is refused if none is left); a key with no list of its own calls what the policy allows. |
| `maxKeyLifetimeDays` | 1 to 3650. A new key's expiry is clamped to it, and "never expires" is not offered. |
| `keyRpmMax` | 1 to 1,000,000. Every API key (`tokedex_ik_…`) in scope makes at most this many requests a minute, and a new key's own rate is clamped to it. |
| `keyBudgetMax` | `{ window, limit }`, such as `{ "window": "month", "limit": "100.00" }`: the most a per-key default budget may allow in that window (§7). |

### 6.3 Review before applying

Every change that could reduce someone's access is reviewed before it is
applied, by one engine shared by the workspace (create and rename), guardrail,
rules, pause, resume, archive, restore, binding and organisation routes and
the policy file. A review lists:

- the keys that lose models, stop working (a pause) or get a lower rate;
- the budgets that go down. A workspace's per-key default that is removed, or
  moved to another window, is compared with the organisation's default that
  then applies to its keys in that window: removing a $100 a month workspace
  default over a $10 a month organisation default lowers every key in the
  workspace to $10, and is reviewed as that reduction;
- the keys the new issuance rules flag, such as a key that outlives a new
  maximum lifetime. They keep working; they are shortened only if the reviewer
  chooses a remediation;
- what widens access: a group bound to a role, a budget raised or removed, a
  workspace resumed, bindings unlocked;
- the bindings that narrow, which take effect at the next sign-in;
- for an archive, the people losing access, the admin keys revoked and the
  pending invites revoked (an invitee's address only for a reviewer who reads
  the workspace's people).

A change to one workspace, on any of its routes, is reviewed over that
workspace's keys only: its review names no key in another workspace, even one
that workspace's own rules flag, and its remediation shortens none there. A
change to the organisation's policy, and a policy file, are reviewed over every
workspace's keys.

The protocol on every reviewed route:

- `?dryRun=true` returns the review and writes nothing.
- A change that reduces access, sent without `acknowledge`, is refused with
  409 `review_required`, carrying the review. Pausing, archiving, binding
  groups and applying a policy file always need an acknowledgement, except a
  pause or a binding change that changes nothing (a paused workspace, the
  bindings it already holds): that is answered as unchanged
  (`"review": null`), and nothing is written or journaled.
- `acknowledge` is the review's `digest` (`sha256:…`). The digest covers the
  store revision the review was computed at, the change, every effect, the
  remediation and who is asking, so it cannot serve as someone else's
  acknowledgement. If anything it depended on has moved, the change is refused
  with 409 `review_stale`, carrying the fresh review to acknowledge instead.
- The review is computed again inside the commit that applies it, over the
  access store as it is then, so a change another replica made that this one
  had not yet read is caught too (§11). If the policy documents the change
  was built on moved, the person or key making it now holds other grants than
  the ones it was checked against (a role taken away on another replica, say),
  or the fresh review no longer matches the acknowledgement, the change is
  refused with 409 `review_stale`; if nothing was acknowledged and the change
  now reduces access, with 409 `review_required`. Nothing is written. An admin
  key whose holder has meanwhile lost a permission it has keeps its grants but
  stops (§10.1), so its change is refused with 401 instead. An
  acknowledgement goes stale whenever the store moves, since its digest covers
  the revision; a change that needs none (creating or renaming a workspace,
  say) lands over another commit that left its documents, and its caller's
  grants, as they were.
- `remediation: { "clampExpiryDays": 1 | 7 | 30 }` shortens the keys a new
  lifetime flags: to fit, and those already past it to that many days from
  today.

The dashboard's "Review before applying" dialog is this protocol. A change
whose dry run needs no acknowledgement (it reduces nothing, and is not a pause,
an archive, a binding change or a policy file that changes anything) is
applied at once, without the dialog; if the commit then refuses it with
`review_required` or `review_stale`, the dialog opens with the fresh review
and "Something changed since this review".

### 6.4 The organisation's policy

`PUT /control/v1/policy` takes `policy` (the org layer), `budget` (the
organisation's budget), `keyBudgetDefault` (every key's default budget) and
`lockIdpBindings` (keep identity-provider bindings to the organisation), with
`remediation` and `acknowledge` as above.

Every write here holds `keyBudgetDefault` under the org layer's
`keyBudgetMax` for its window, whether or not the request sends either:
lowering the cap below the current default is refused with 400
`exceeds_policy` on `keyBudgetDefault`, unless the same request lowers or
removes the default. A policy file judges the organisation's default only when
it changes it, so a file may lower the cap below it; every write here is then
refused the same way until one brings the default under the cap.

### 6.5 Which workspaces may call a model or provider

Every model the gateway serves is in every workspace, models added later
included, and every upstream provider is on in every workspace, until an org
Owner or Admin restricts one to selected workspaces. A workspace created later
is not among them, so it starts without the model, or with the provider off.
A model restriction acts on the public model id a key names: a router
(`aa/…`) is its own id, and restricting one of its candidates does not stop it
choosing that candidate. A provider restriction acts on every deployment that
calls that provider (`providerId`, the host a request is sent to: a model
served through another host is unaffected). Since a newly added model is in
every workspace until someone restricts it, the Models page marks a catalogue
model added in the last 14 days as new, from the day each
`/control/v1/catalogue/groups` row carries (`addedAt`). A router's
Groups carry the day of the model it points at now, so it is never marked.

- `GET /control/v1/policy/model-access` (`workspaces.read`, install-wide)
  lists every restricted model with the workspaces that may call it.
- `PUT /control/v1/policy/model-access` (`workspaces.manage`) with
  `{"modelId": "<id>", "workspaces": ["ws_…"]}` restricts a model (`[]` keeps
  it from every workspace), and `"workspaces": "all"` lifts the restriction.
  The id is in the body, since ids like `aa/fast` hold a slash. It is
  reviewed like any change that reduces access (kind `policy.model_access`):
  `keysLosingModels` names each live key that loses it, with the models in
  `restricted`, and the change applies only with the review's digest
  (`?dryRun=true` previews it). Lifting one needs no acknowledgement.
- `GET /control/v1/policy/provider-access` (`workspaces.read`, install-wide)
  lists every restricted provider with the workspaces it is on in, and
  `PUT /control/v1/policy/provider-access` (`workspaces.manage`) with
  `{"providerId": "<id>", "workspaces": ["ws_…"] | "all"}` restricts or lifts
  one; a provider the gateway does not route to is refused with 400
  `unknown_upstream_provider`, unless it is restricted already. Turning a
  provider off is always reviewed (kind `policy.provider_access`), even where
  every model still answers, since its traffic moves: `providersNarrowed`
  has one entry per workspace it goes off in, with the models no ready
  provider still on there serves (`unreachable`) and those that move to
  another (`rerouted`), and `keysLosingModels` names each live key that
  loses one, with the models in `providerOff`. Turning one on again is a
  widening (`providers allowed again`).
- On both, each listed workspace must exist (400 `unknown_workspace`). An
  archived one is refused with 409 `workspace_archived` unless it has the
  model or provider already, because it is listed now or the model or
  provider is in every workspace. A restore then brings back only access
  someone reviewed, and an existing list can still be edited around it.
- `GET /control/v1/workspaces/:id/availability` (`workspaces.read` in that
  workspace) says, for each enabled, listed model the gateway serves, its
  providers (a router's through its candidates), those off there
  (`providersOff`), and whether the workspace's keys can call it, most
  fundamental first: `workspace_paused` (the workspace is paused, so every
  inference key there is suspended until it is resumed; every model says
  so while it is), `needs_provider_key` (no deployment of it is ready),
  `provider_off` (every ready provider of it is off there), `restricted`
  (kept to other workspaces), `not_listed` (the workspace allows only the
  models its guardrail or rules list) or `available`; `restricted` says
  whether model access keeps it from there even when another reason comes
  first. `workspaceStatus` is the workspace's own status (`active`,
  `paused` or `archived`). Its `providers` list says, per provider, whether
  it is `connected`, `not_configured` or `off` there, how many models it
  serves (`models`, callable there or not), and how many of those the
  workspace's keys can call through it now (`callableModels`: `available`
  there with a ready deployment on that provider, so 0 where it is off or
  not configured, or the workspace is paused). Each `available` model also
  carries `prices`: per provider and upstream model the workspace's keys can
  reach (a ready provider on there), its rates per million tokens (`price`,
  null with no price) and whether it is `free`. That is how a Developer or
  Workspace viewer, who holds no `pricing.read`, sees what the models they
  can call cost; the price list (`GET /control/v1/pricing`), with where each
  price comes from, its overrides and the month's calls, stays install-wide.
  It never names the other workspaces, credential names or where
  credentials are kept.
- Every workspace reply (the list and one workspace) carries `modelAccess`:
  `mode` (`all` or `listed`), `listed` (the allow list's length), and how many
  served models (`restricted`) and providers (`providersOff`) are kept from
  it.

A key in a workspace kept from a model is refused it with the usual 403, and
`/v1/models` leaves it out. A named fallback to it is refused too; like a key
with a model list, such a key is refused a fallback the provider chooses.

A key in a workspace with a provider off never has that provider called: the
Engine treats its deployments as not ready for the key's calls, so a model or
router another ready provider serves routes there, and a provider's own
fallback stays on that provider. A model none of whose providers is on there
is refused with the usual 403 and left out of `/v1/models`, and a
conversation pinned to a deployment on that provider (a continued response or
a tool-call lease) is refused 403 rather than moved. The budget pre-check
prices only the deployments the key may reach.

A custom model counts as the provider whose API it calls: one whose base URL
has the origin of a reviewed provider's deployments (a fine-tune on that
provider's own API, say) is that provider's, and every other custom model is
`operator`'s, which the availability and the Providers page call **Custom
endpoints** and which is restricted like any provider (`"providerId":
"operator"`). Where its provider is off, a custom model is refused with the
same 403, left out of `/v1/models`, said as `provider_off` in a workspace's
availability, and counted in its provider's `models`. An origin two reviewed
providers share names neither, so a custom model there is Custom
endpoints'.

### 6.6 The policy file

The whole organisation's policy is one document: the org layer and budgets,
every workspace's metadata, guardrail, rules, budgets and identity-provider
bindings, and the models restricted to some workspaces, keyed by workspace
slug. A file's `modelAccess` lists each restricted model with the slugs of the
workspaces that may call it, or `all` to lift it, and its `providerAccess` each
restricted provider (`provider`) the same way; one the file leaves out keeps
its access, and one newly restricted must be one the gateway serves or routes
to. It never carries a key, a
secret or who holds which role, so applying one can never mint a key or grant a
person anything directly; binding a group is the one thing in it that hands a
role to anyone, and its review flags each binding.

- **Export**: `GET /control/v1/policy/export?format=yaml` (or `json`), with
  `workspaces.read`.
- **Plan**: `POST /control/v1/policy/plan` with `{"document": "<file text>"}`
  returns every change by path (`+`, `~`, `-`), a summary and the review.
- **Apply**: `POST /control/v1/policy/apply` with the same `document` and
  `"acknowledge": "<the plan's digest>"`.

Planning and applying are a signed-in session's only (never a key), applying
needs "Confirm it's you", and both need `policy.apply` (org Owners and Admins).
The applier also needs, entry by entry, what that part of the file changes:
`workspaces.manage` for the org layer, any workspace's metadata, guardrail
or budgets, and `modelAccess` and `providerAccess`, `workspace_rules.manage`
for its rules and `idp_bindings.manage` for its bindings. Nothing is applied unless all of it may be.

How a file is read:

- `version: 1` is required; the file is at most 512 KiB of YAML or JSON.
- An unknown field is refused with its line and column. Keys must be unique,
  aliases are bounded, and `__proto__`, `constructor` and `prototype` are
  refused.
- A workspace the file leaves out is left as it is.
- A workspace the file lists is replaced by its entry: a field the entry leaves
  out is cleared, except `status`, which keeps its current value (`slug` and
  `name` are required). The `org` section is required and
  is replaced the same way.
- A new workspace takes no `id`; one is minted on apply. An existing one may
  carry its `id`, which must match its slug's.
- A file can pause and resume workspaces but not archive or restore them, and
  the Default workspace keeps the slug `default`. An archived workspace's
  entry adds no binding, as its bindings route adds none, so a restore brings
  none back (400 `policy_file_invalid` at the binding). Likewise `modelAccess`
  and `providerAccess` give an archived workspace no model or provider it does
  not have already, as their routes do (400 `policy_file_invalid` at
  `modelAccess[i].workspaces[j]` or `providerAccess[i].workspaces[j]`), so an
  exported file still plans.
- Bindings follow §5.5: a new or changed one must name a provider the
  providers file configures, or the file is refused with 400
  `policy_file_invalid` at the line and column of its `providerId` (path
  `workspaces[n].idpBindings[i].providerId`). A binding the workspace already
  holds, unchanged, is kept as written, so an export always plans.

```yaml
version: 1
org:
  policy:
    maxKeyLifetimeDays: 90
  budget: { window: month, limit: "5000.00" }
  keyBudgetDefault: { window: month, limit: "100.00" }
  lockIdpBindings: false
workspaces:
  - slug: checkout
    name: Checkout
    purpose: project
    guardrail:
      models: [aa/openai, aa/anthropic]
    budget: { window: month, limit: "500.00" }
    idpBindings:
      - { providerId: company, group: checkout-developers, role: developer }
```

## 7. Budgets and limits

Spend is counted for every call, whether or not a budget watches it: a budget
only names a counter, so deleting, recreating or rotating never resets spend.
A key's own budget ends when the key is revoked or purged, in the same commit
(§1.5); its spend stays in the ledger, in the key's usage and in the spend
report.

| Budget | Set by | Where |
| --- | --- | --- |
| The organisation's | Org Owners and Admins | `budget` in the org policy |
| A workspace's | Org Owners and Admins | `budget` on the workspace's guardrail, or when creating it |
| Every key's default, organisation-wide | Org Owners and Admins | `keyBudgetDefault` in the org policy |
| Every key's default, in one workspace | Org Owners and Admins on the guardrail; the workspace's admins in its rules, only lower | `keyBudgetDefault` |
| One key's own | Org Owners and Admins (the key drawer's Budget tab, or the API), or its template at mint (§1.5) | `POST /control/v1/budgets` with target `{ "kind": "key", "id": "<keyId>" }` |
| One person's, across the organisation | Org Owners and Admins (the person's Budget tab on Members, or the API) | `POST /control/v1/budgets` with target `{ "kind": "user", "id": "<userId>" }` |
| One person's, in one workspace | Org Owners and Admins, and that workspace's admins | `POST /control/v1/budgets` with target `{ "kind": "user", "id": "<userId>", "within": { "kind": "workspace", "id": "<workspaceId>" } }` |
| One model's, across the organisation | Org Owners and Admins (Set budget on Spend & budgets, or the API) | `POST /control/v1/budgets` with target `{ "kind": "model", "id": "<public model id>" }` |
| One model's, in one workspace | Org Owners and Admins, and that workspace's admins | `POST /control/v1/budgets` with target `{ "kind": "model", "id": "<public model id>", "within": { "kind": "workspace", "id": "<workspaceId>" } }` |

The organisation's, a workspace's and the per-key default budgets are policy:
they are written only through the reviewed routes above, and the generic
budgets route refuses them (409 `managed_by_workspace_policy`).

**A person's budget** caps what one person spends through every key they
hold: their personal inference keys and playground keys, the keys the ledger
charges to them. Across the organisation it reads their `user` counter. In
one workspace it reads their `member` counter there (scope id
`<workspaceId>:<userId>`), which every request through a personal key in that
workspace is charged to, beside the key, the person, the workspace and the
organisation. Workspace keys, which no person holds, are charged to no
person. A person's budget binds like any other: the next request once it is
spent is refused before it is sent upstream (402 `budget_exceeded`). It
replaces no per-key default, since those bind keys, never people. It is
written as the install across the organisation, and as its workspace within
one, so a workspace admin, whose role holds `budgets.manage` over their
workspace, sets, changes and removes their people's budgets there and nothing
else: the workspace's own budgets and per-key defaults stay its rules', and a
key's own budget the install's. A new one names a person who is not
deprovisioned and, within a workspace, one that is there and not archived. It
is read as the person where it binds, by whoever may read that person's spend
there (a developer reads their own in their workspace, never a colleague's),
and by install-wide readers; anyone else is shown none of it, as for a key's.
`GET /control/v1/budgets?targetKind=user&targetId=<userId>` lists a person's,
and a workspace's list (`?workspaceId=`) includes theirs within it and, marked
`inherited`, theirs across the organisation for anyone with a role or a
personal key there.

**A model's budget** caps what every request naming one public model costs,
whoever makes it and through whichever key: the model id the request sends
(a router's own id for a router, not the models it routes to).
Across the organisation it reads that model's `model` counter there
(`org_default:<model id>`); in one workspace, its counter in that workspace
(`<workspaceId>:<model id>`). Every request is charged to both once its body
names the model, beside its key's chain, so the gate checks a model's budgets
after reading the body and before dispatch, as it checks unpriced models: the
next request naming a spent model is refused (402 `budget_exceeded`, "the
model budget [in this workspace] ... is spent", its amounts never shown, as
the spend is everyone's). A model id is any text a client may send (up to 512
characters, no control character), so the `model` scope's id is checked apart
from other scopes'; the first colon ends the workspace. A new one names a
model a key may name (else 404), and within a workspace one that is there and
not archived. Like a person's, it is written as the install across the
organisation and as its workspace within one, so a workspace's admin sets
their workspace's; it is read as the workspace it binds (or the install), and
listed for a workspace (`?workspaceId=`) when it binds there: within it, or,
marked `inherited`, across the organisation for a model the workspace may call.

**Alert only.** A budget on one key, person, model or workspace may set
`onLimit: "alert"` (the default is `refuse`). An alert-only budget raises its
alerts like any other and binds no request: the gate never refuses, pre-checks
or holds an in-flight slot for it, and it replaces no per-key default. A
per-key default always refuses. A writer held to a ceiling may not turn a
refusing budget into one, as they may not lift it.

A budget is read as the scope it binds: a workspace's, and that workspace's
per-key default, by anyone with `budgets.read` there; the organisation's and
the organisation-wide per-key default by install-wide readers. A key's own
budget is read by install-wide `budgets.read` holders (org Owners, Admins and
Viewers, and an admin key granted it), and by whoever may read that key's
spend and holds `budgets.read` over it: its holder (a developer reads only the
keys they hold, never a colleague's or a workspace key's), its workspace's
admins and viewers, and an admin key granted `spend.read` and `budgets.read`
over the key. They see it in
`GET /control/v1/budgets?targetKind=key&targetId=<keyId>` and
`GET /control/v1/budgets/:id`, and a reader of the key's spend also in
`GET /control/v1/spend/subject?keyId=`. For anyone else holding
`budgets.read`, the list leaves it out and `GET /control/v1/budgets/:id`
answers 404, as for an unknown budget; a caller holding no `budgets.read` at
all gets 403, as on any budget. Changing or
removing a key's budget still needs install-wide `budgets.manage`; the key
drawer offers the change only then, and only with install-wide
`budgets.read`, since it lists the key's budgets first.

`GET /control/v1/budgets?workspaceId=<id>` lists, of the budgets the reader
may see, those that bind requests in one workspace: the organisation's, the
organisation's per-key default unless the workspace's own default replaces it
in that window (see **Per-key defaults** below), the workspace's own and its
per-key default, its keys' own, and its people's: each one's within the
workspace and, for anyone with a role or a personal key there, each one's
across the organisation. Each row then carries `inherited`: true for the
organisation's own, its per-key default and a person's across the
organisation, false for the rest.

- **Windows**: `day`, `week` (from Monday), `month` and `total`. Day, week and
  month are calendar windows in UTC; a `total` budget counts from when it was
  created.
- **Stacking**: every budget that binds a key applies: its own, its
  holder's (within its workspace and across the organisation), its
  workspace's, the organisation's and the per-key defaults, and once the
  request names its model, that model's (within the key's workspace and
  across the organisation). Any one that is
  spent refuses the call with 402 `budget_exceeded`.
- **Per-key defaults**: the organisation's applies to every key. A workspace's
  default set by the organisation replaces the organisation's for that
  workspace's keys in the same window; one the workspace's admins set in its
  rules applies beside the organisation's, and may only lower what its keys
  already have, never raise or remove it. Each is held under `keyBudgetMax` for
  its window when it is written. A workspace's default is judged only then: a
  cap lowered later, by the organisation, the guardrail or the rules, leaves a
  workspace default already above it as it is until that default is next
  written. The organisation's own default is also judged on every
  `PUT /control/v1/policy` (§6.4). A key's own budget that an org Owner or
  Admin creates replaces them for that key in its window; one from its
  template applies beside them.
- **Beside or instead**: a budget that applies beside the defaults (a key's
  from its template, a workspace's default from its rules) replaces them only
  once an org Owner or Admin loosens it, by raising its limit or letting it
  serve unpriced models. Changing its note or alerts, or lowering it, keeps it
  beside them, so a lower default still binds. One that already replaces them
  keeps doing so through any change the org makes.
- **Prices**: the spend ledger and gateway-recorded observability costs use
  the same calculation. An operator override wins over the installed
  catalogue's price card for the dispatched provider API and upstream model.
  Cards can price cache reads/writes, long-TTL writes, input-size tiers,
  reasoning and hosted-tool calls. An override names the provider and
  upstream model, across provider APIs. In **Pricing**, **Set price** replaces
  the card with basic input/output rates, **Mark as free** sets a free
  override and **Use the default** removes an override. Changing prices
  affects later requests, not recorded spend.
- **Unknown prices**: a model the gateway has no price for is refused with 403
  `price_unavailable` while any budget that binds the key refuses unpriced
  calls. Budgets set by policy always do; a budget created through
  `POST /control/v1/budgets` does unless it says `"unknownPrice": "allow"`, in
  which case the call can proceed and is recorded as unpriced: it adds no
  cost, and reports count it apart from priced calls. A requested hosted tool
  without an explicit fee in the effective card is also an unknown price
  under this check; a basic input/output or free override does not supply
  those tool fees. Set a price with `POST /control/v1/pricing/overrides`.
- **Rates**: a key's own `rpm` and the policy's `keyRpmMax` are counted on
  each replica separately, so with three replicas a key can make up to three
  times its rate.
- **In flight**: nothing is set aside when a call is admitted. A budget is
  checked before each call and charged as each call ends, so the calls still
  running when it runs out are all charged, and it ends past its limit. While
  any budget binds a key, its concurrent requests are capped, and the caps
  bound how far: on one replica, a budget can end past its limit by up to its
  cap times the most one request can cost, counting every attempt its
  failovers make. The cap is 32 requests for a key's own budget and the
  per-key defaults (`TOKEDEX_LIMITS_MAX_IN_FLIGHT_PER_KEY`), and 256 for a
  workspace's or the organisation's, shared by all their keys
  (`TOKEDEX_LIMITS_MAX_IN_FLIGHT_PER_SCOPE`). Replicas multiply it: each
  admits on its own view of the spend, which holds another replica's only once
  that replica has written it (within 50 ms) and this one has read it (every
  `TOKEDEX_SPEND_SYNC_INTERVAL_MS`), so within that time each can spend the
  budget by itself. A key with a $0.05 budget making $0.035 calls can reach
  $1.12 on one replica (32 calls at once), and $3.36 on three. For small
  budgets, lower the per-key cap, which applies to every budgeted key: at 1,
  one replica ends a key's budget at most one request past its limit.
- **Calls without a usage report**: a call is priced from its provider's
  reported usage. One that ends without a usable report (its client cancels a
  stream before the provider's last frame or abandons a call, or the
  connection drops) records a conservative estimate: visible input at one
  token per UTF-8 byte, allowances for referenced content, and all the output
  it allowed (or the streamed byte count, if larger). Provider framing and
  media processing can differ, so this is not a guaranteed maximum. The
  output allowance is its `max_tokens`, which the gateway
  sends upstream as stated, even past what its deployment declares; when it
  names none, the most the deployment it went to declares it produces (for
  each attempt a failover makes, its own deployment's), and 128,000 tokens
  where that declares none either. Each target of a provider-managed fallback
  (Anthropic's `fallbacks`) is charged the `max_tokens` it is sent: its own,
  else the request's, else the ceiling of the deployment the call went to.
  When its client leaves, the gateway requests upstream cancellation. For an
  operation with reviewed cancellation evidence, a measured median answer
  speed, and a request signed by the environment credential, the gateway can
  estimate a cut stream's output from its relayed UTF-8 bytes plus three times
  AA's median answer tokens per second for the unseen
  interval and the reviewed post-cut stop time, rounded up. The full allowance
  caps the estimate and the relayed bytes set its floor, even above the
  allowance. The interval starts at dispatch when reasoning is hidden or relay
  lag is unknown. Otherwise it starts at the last observed output minus the
  reviewed relay lag, at the earliest at dispatch. Three times the median is a
  pricing policy with accepted tail risk. Faster generation, including hidden
  reasoning, can result in a higher provider bill than the estimate. Where the
  evidence, speed or client cancellation is absent, the gateway uses the full
  allowance. The effective price card includes applicable cache and tool
  charges, and the spend report marks these charges as estimated (§8).
  Complete tool payloads count towards the relayed-byte floor even when
  they arrive only on a Responses item. An Anthropic final usage update is
  charged as reported once the stream is eligible for `message_stop`, even
  if the stream ends before that event arrives.
- **Ended keys**: a revoked key takes no new budget: `POST /control/v1/budgets`
  for it, or a `PATCH` of a budget on it, answers 409 `key_revoked`. A key id
  no record holds, never issued or already purged, takes none either (404
  `not_found`). A key that expires
  without being revoked keeps its budget until it is revoked or purged.
- **Adjustments**: `POST /control/v1/budgets/:id/adjustments` with a signed
  USD `amount` and a `reasonCode` (`correction`, `grant` or `refund`) moves the
  counter the budget reads, in its window; it needs install-wide
  `budgets.manage`. A credit (a negative amount) gives back at most what the
  budget has counted there, or 400 `validation_failed`. That is judged
  against what the spend ledger holds, inside the write: with a shared
  database, two credits sent to two replicas at once, or to a replica that
  has not yet seen the other's, cannot both give back the same spend. Send
  `Idempotency-Key` to retry safely: the same key with the same amount and
  reason is answered as the first was and applies nothing, and with a
  different amount or reason is 409 `unique_conflict`, also when the two
  arrive together on different replicas. Send `windowStart` (the budget's
  `progress.windowStart` when you read it) to adjust that window or none: a
  credit worked out from yesterday's count and sent after midnight is
  refused with 409 `budget_window_ended` rather than taken off today's
  spend. That is judged again inside the write, and a retry of an
  adjustment already made is still answered as the first was after its
  window has ended. The key drawer's **Reset spend** sends all three: a
  credit of the window's whole counted spend, with the reason chosen, an
  `Idempotency-Key` and the window, so a retried click applies once. Left
  open until the window ends, the dialog stops offering the reset and
  re-reads the budget.

| Variable | Meaning | Default |
| --- | --- | --- |
| `TOKEDEX_LIMITS_MAX_IN_FLIGHT_PER_KEY` | Concurrent requests one budgeted key may have. | `32` |
| `TOKEDEX_LIMITS_MAX_IN_FLIGHT_PER_SCOPE` | Concurrent requests shared by every key under one budgeted workspace, or under a budgeted organisation. | `256` |
| `TOKEDEX_SPEND_SYNC_INTERVAL_MS` | With a shared database, how often a replica writes its spend and reads what the others spent. A replica sees another's spend within one interval plus 50 ms, which bounds how long replicas multiply a budget's overshoot (In flight, above). | `1000` |
| `TOKEDEX_SPEND_MAX_STALENESS_MS` | When spend has waited longer than this to be written, or a shared ledger has not been read for this long, budgeted keys are refused with 503 `limits_unavailable` rather than spend unchecked. Unbudgeted keys keep working. | `300000` |
| `TOKEDEX_SPEND_SPILL_DIR` | Where spend the ledger could not write yet is kept until it can be, so a restart loses none of it. Replicas sharing a database may share one directory. | `spend-unwritten` beside `access.sqlite`; with a database, in the state directory (`~/.tokedex/state/spend-unwritten`) |

The gateway refuses to start if it cannot read its spend ledger, since budgets
would otherwise start from zero. A spend write that fails drops nothing: it is
retried once a tick, not once a request (each
`TOKEDEX_SPEND_SYNC_INTERVAL_MS` with a shared database; every five seconds,
or that interval if longer, with the embedded ledger), logged once as `spend
settlements could not be written`, and budgeted keys get 503
`limits_unavailable` until it succeeds (at once with the embedded ledger, after
`TOKEDEX_SPEND_MAX_STALENESS_MS` with a shared database, or sooner once more
than 100,000 settlements are waiting). Until the write succeeds, every
settlement waits in the replica's memory, about half a kilobyte each, with no
cap: unbudgeted keys keep serving and adding to them, so an hour's outage at
100 calls a second holds some 360,000, around 180 MB. The log line says how
many were waiting when writes began to fail.

Until the ledger takes them, those settlements are also kept on local disk, in
`TOKEDEX_SPEND_SPILL_DIR`: when a write fails, and at each retry what was
settled since; while a write neither fails nor returns (a database that stopped
answering), at each tick once the oldest has waited two seconds; and at
shutdown, before the last write is tried. A restart loses none of that spend.
Each goes to disk once, as about 0.6 KB, in files of at most 10,000
settlements, and stays in memory too until the ledger takes it, so the disk
fills as memory does, with no cap either: the hour above writes some 220 MB.
A crash loses what was settled since it was last kept: at most a tick's spend
while writes fail, and two seconds and a tick's while they hang. Shutdown waits
at most two seconds for its last write; what that does not take stays kept.
The next start writes them to the ledger before it reads its counters, and
refuses to start while it cannot, as it does for a ledger it cannot read; a
file there it cannot read stops the start too, and is named, so it can be
moved aside (its spend then goes uncounted). A shutdown that can keep them
nowhere logs how many were lost and exits non-zero. Replicas sharing a
database may share the directory: each writes files of its own, whichever
starts next writes them all, and a settlement written twice is charged once
while the ledger still holds it, which is for 35 days after it settled.
Removing a file whose spend the ledger has taken is tried again until it
succeeds, rather than left to a later start. A file names the database it was
kept for by an id that database holds, not by its address: a gateway on that
database writes it however the database is reached and wherever the directory
moved, and a gateway on any other leaves it alone and names it in a warning.

The default is beside `access.sqlite`, on whatever keeps the embedded ledger.
With a database it is in the state directory, which in a container is the
container's own filesystem: it survives the container restarting (as
`restart: unless-stopped` restarts it after a crash) but not the container
being replaced, by a `docker compose up` that recreates it or a scheduler that
moves it. Mount a volume at `TOKEDEX_SPEND_SPILL_DIR`, one every replica may
share, to keep that spend through either; `compose.self-host.yaml` mounts its
`spend-unwritten` volume at the default path. The directory must be writable
by the gateway's user (uid 1000 in the image): the gateway only finds out it
is not when it first needs to keep spend there, during an outage.

A settlement no spend store could keep is refused before it is counted, so that
call's spend goes uncounted, and logged as `a spend settlement was refused`;
the gateway records what providers report in a form every store keeps, so this
should never be seen.

### 7.1 The playground

Anyone signed in who may use keys in a workspace (an org Owner or Admin, or
that workspace's admin or developer) gets short-lived playground keys from
their dashboard session: at most three live per session, each for at most an
hour and never past the session's idle deadline. A fourth revokes the
session's oldest to make room, so a reload or a second tab never locks the
Playground out. They are revoked when the session ends. A playground key is
personal and made in the workspace selected in the sidebar
(`POST /control/v1/playground-keys` takes its `workspaceId`): it is held to
that workspace's policy and the models it may call, and its spend counts
there. Every playground key ends within the hour and names its models,
whoever writes it. Minted without
`allowedModels`, it names every model the gateway knows, served now or not, so
a provider connected later is callable without a new key; it is never
unrestricted. A key names at most 256 models, so on a gateway that knows more,
the models served now come first. A person's playground keys share $1 a day between them, on top
of the organisation's and the workspace's budgets and the per-key default, and
may call only what the workspace's policy allows.

An org Viewer or Member with no role in a workspace that uses keys gets no
playground key (`holder_cannot_hold_keys`), and a workspace viewer has none
either. For a reader who spends nothing, see §1.3.

### 7.2 Spend alerts

Every budget has **alert thresholds**, percentages of its limit
(`alertThresholds`). When its spend crosses one, the gateway raises an alert.
Everyone who may see the alert finds it in their inbox. It is unread, and
counts in the dashboard's badge, only for those its budget tells
(`alertRecipients`): `admins`, whoever may change the budget (`budgets.manage`
over the budget's resource), and `person`, the person it is about (a key's
holder, or the person a person's budget binds). Anyone else finds it already
read. `alertRecipients` is a list of either, both or neither; left out, a
budget tells its admins and, when it is about one, its person. `person` is
refused on a budget about no one person (a model's, a workspace's or the
organisation's). It is judged as the budget is now, so changing it changes
what is unread at once; a deleted budget's alerts tell whom a new one on its
target would. An administrator can also have alerts sent by email and to
Slack, whoever the budget tells. An alert only warns: the budget still refuses calls once it
is spent, and not before.

Budgets set by policy, and the budget a template gives a key (§1.5), alert at
50, 75, 90 and 100%. A budget created through `POST /control/v1/budgets` takes
`alertThresholds`: at most eight whole percentages from 1 to 100, ascending,
and the same four when it is left out. `[]` turns its alerts off. A `PATCH`
of the budget changes them. The playground's daily allowance (§7.1) raises no
alerts; a per-key default still alerts on each playground key it binds.

**How a crossing is found.** Every replica evaluates every budget that has
thresholds, every 15 seconds by default. It reads its own view of spend, the
one the budget gate admits calls by, so an alert says what the gate would. A
budget is read on the counter it binds: its own, or, for a per-key default,
each key the default binds, playground keys included, since the gate holds
them to it (§7.1). A person's budget alert names the person, and where it
binds them; it is seen by whoever may read that person's budget (§7). Evaluation runs beside the request path, never on it, so no
call waits for an alert, even when the alert store is slow or a receiver
hangs. While budgeted keys are refused with 503 `limits_unavailable` (§7),
budgets are not evaluated, since their counters cannot be trusted.

On the first pass, a budget already past a threshold in its current period
raises one alert at the highest threshold reached. Nothing is emailed or sent
to Slack until an administrator adds a channel.

**Once per threshold.** A threshold is marked once per budget, per key,
person, workspace or organisation whose spend it reads, and per period: the day, week
or month of the budget's window, or its whole life for a `total` budget. That
holds however many replicas see the crossing. One crossing raises one alert,
at the highest threshold it reaches, and `crossed` lists the thresholds it
announces: those it newly reached, and those a raised limit re-arms (below).
Spend that goes from 40% to 95% between two passes is one alert at 90, with
`crossed: [50, 75, 90]`.

A threshold reached below one already alerted in the period is marked without
an alert. This happens when another replica's view ran ahead, or when a lower
threshold is added to the budget. Each mark keeps the spend of the alert that
made it, or that last announced it again; one made without an alert keeps
what the period was already told of. A crossing alerts again at a marked
threshold only for spend no alert of the period told of. So a credit never
repeats an alert: spend that comes back to an amount already told of, used up
included, is not told of again. Raising the limit never repeats one either,
but its thresholds alert again as spend climbs past what was told of: a $10
day used up, then raised to $20, says nothing at $10 of $20, and alerts at 75
when $15 is spent, at 90 at $18 and at 100 at $20 (one alert, with
`crossed: [90, 100]`, if spend jumps from under $18 to $20). Lowering the
limit alerts on the thresholds it newly crosses. The next period starts
afresh, and a `total` budget alerts on each threshold once unless its limit
is raised. A policy that changes a budget's window replaces the budget, so
the new one has thresholds of its own.

**After a period ends.** Spend keeps landing in a period for a while after it
ends: a request admitted at 23:59 is counted in the day it was admitted, even
when it settles after midnight. So for 70 minutes after each day, week and
month boundary, every replica also reads the period that just ended from the
spend store, and alerts on what crossed late. Each read goes on from the
last, less a margin, and in the last ten minutes one reads the whole period
again, for a write whose commit took longer than that margin. It judges only
budgets created and last changed before the period ended, so a budget made or
lowered since is never held to spend it did not govern. It never judges a period that ended
before the gateway first ran. A
`total` budget never ends, so it has no such pass.

**Who sees an alert.** Exactly the readers who see its budget's limit and the
spend as money:

- the reader holds `budgets.read` over the budget, as
  `GET /control/v1/budgets` lists it (§7);
- the reader sees the amounts of both the budget and the key or workspace that
  spent (§1.3);
- for an alert a per-key default raised, the reader also holds `spend.read`
  over that key.

An alert whose amounts the reader would see hidden is not shown at all. So:

- org Owners, Admins and Viewers, and the master key, see every alert;
- someone whose org role is Member, or who has none, sees, in their
  workspaces, the alerts of the workspace's own budget and of its keys' own
  budgets: a workspace admin or viewer sees every key's, a developer only
  their own keys'. They never see the organisation's budget's alerts, or a
  default's: a default's limit is shown as the organisation's money;
- an admin key sees what its grants reach;
- a reader who holds no `budgets.read` at all is refused (403).

The reader's roles are judged as they are now, and the alert's subject as it
was when the alert was raised. A role taken away hides the alert at once. A
key moved or purged since still shows its alert to the readers it was raised
for.

**The inbox.**

```
GET  /control/v1/alerts?filter=unread&limit=50
GET  /control/v1/alerts/unread-count
POST /control/v1/alerts/read          {"alertIds": ["alr_…"]}  or  {"all": true}  or  {"all": true, "cursor": "…"}
```

- `GET /control/v1/alerts` lists the alerts the reader may see, newest first.
  `filter` is `unread` or `all` (the default). `workspaceId` narrows it to the
  alerts raised in one workspace (its budgets' and its keys'), as does the
  same parameter on the unread count and on marking all read. `limit` is 1 to 100, 50 by
  default. Pass `nextCursor` back as `cursor` for the next page; a reply has
  one only when an alert the reader may see follows, or when the look ran out
  before it could tell, and then it goes on from where the look stopped. One
  request looks through a bounded number of stored alerts, so a page may come
  back short, or empty, with a cursor to go on from, however many alerts the
  reader may not see sit above the next one they may; the dashboard shows such
  a page empty and offers Next. A cursor is sealed and opens only for the
  reader it was issued to, and only on the walk it came from: one from
  `filter=unread` or `all: true` goes on only an unread walk, since on one of
  every alert it would skip the read ones above it (`invalid_cursor`
  otherwise). It never says when an alert the reader may not see was raised,
  and one position always seals alike.
- `unread-count` answers `{ "count", "capped" }`. The count stops at 100, and
  `capped` says there may be more, or that the look ran out first. Reading it
  never counts as a session's activity.
- A read of the list that carries `X-TOKEDEX-Passive: 1` does not count as
  activity either: the dashboard sends it when it reads an open inbox again
  at the badge's check. Without it, a read of the list is activity, as any
  other request is.
- `POST /control/v1/alerts/read` marks up to 200 named alerts read, however
  many newer unread ones there are, or, with `all: true`, the newest 5,000
  unread a call. Ids the reader may not see, and ids that do not exist, are
  ignored alike. The reply is `{ "marked", "more" }`: how many alerts the call
  newly marked, and whether unread alerts the reader may see may remain past
  what it reached (`more` is true too when it ran out before it could tell; a
  named mark answers `false`). When `more` is true, the reply carries
  `nextCursor`: after the last unread alert the call reached, even when
  another session of the reader's marked them first and `marked` is 0, or
  where it ran out among alerts the reader may not see. Pass it back as
  `cursor`, with `all: true`, to go on from there. Starting
  again from the newest instead looks through every alert just marked first,
  so in a long inbox it may stop short. The dashboard's **Mark all read**
  follows `nextCursor` for up to 20 calls. When it runs out of calls it says
  unread alerts may remain; then, as after a call that failed, it stays
  offered, and choosing it again goes on from the last cursor until the
  inbox is left or reloaded. Once that reaches the end, it starts once more
  from the newest, keeping its last call for that, so alerts that arrived in
  between are marked too.

Read state is per reader. A person's sessions and personal access tokens share
one, each admin key has its own, and the master key has one. An alert older
than 30 days reads as read. Alerts are kept for 180 days.

An alert carries:

- `threshold`, and `crossed`;
- `percent`: of the limit, rounded down, at most 999;
- `exhausted`: the budget is spent;
- `spent`, and `period`: the window's `start` and `end`, both `null` for a
  `total` budget;
- `budget`: its `id`, `window`, `target`, `appliesVia` (`default` for a
  per-member default), `limit` and `thresholds`. `exists` turns false once the
  budget is deleted;
- `affected`: the organisation, workspace or key that spent, named as it is
  now;
- `links.spend`: the month on the **Spend & budgets** page (§8), in the
  workspace that spent (`ws=all` for the organisation's), filtered to what
  spent, when the reader may open it. Otherwise `links.fallback` is the
  nearest page they may open: the workspace's Settings, or the key's drawer
  on its API keys page.

In the dashboard this is the **Alerts** page (§2).

**Where alerts are sent.** Org Owners and Admins choose where alerts go beyond
the inbox: in the **Delivery** tab of the Alerts page, or under
`/control/v1/alert-channels` and `/control/v1/alert-slack`. These routes need
install-wide `settings.manage`, `spend.read` and `budgets.read`, held in a
person's or the master key's dashboard session. They refuse an admin key, a
session an admin key was exchanged for, a personal access token and the
master key in a header (403 `session_required`). Every change also needs
"Confirm it's you" (§4.3), except cancelling an Add to Slack round trip
(below). So no key, wherever it leaked from, can point the organisation's
spend at a destination of its own. An install has at most 10 channels. The
dashboard calls a channel a connection (an email connection, a Slack
connection), keeping "Slack channel" for Slack's own; this section keeps the
API's word.

```
GET    /control/v1/alert-settings
GET    /control/v1/alert-channels
POST   /control/v1/alert-channels
GET    /control/v1/alert-channels/:channelId
PATCH  /control/v1/alert-channels/:channelId
DELETE /control/v1/alert-channels/:channelId
POST   /control/v1/alert-channels/:channelId/test
GET    /control/v1/alert-channels/:channelId/deliveries
GET    /control/v1/alerts/:alertId/deliveries
PUT    /control/v1/alert-slack/app
DELETE /control/v1/alert-slack/app
POST   /control/v1/alert-slack/installs
POST   /control/v1/alert-slack/installs/complete
POST   /control/v1/alert-slack/installs/cancel
```

A channel is `email` or `slack`, has a `name` of up to 80 characters, can be
switched off (`"enabled": false`), and has a `filter`:

| Field | Meaning | Default |
| --- | --- | --- |
| `minThreshold` | The channel takes an alert raised at this percentage or above. | `1` |
| `workspaceIds` | Up to 50 workspaces. The channel takes alerts about these workspaces and their keys. `null` takes every alert, the organisation's included. | `null` |
| `perKeyDefaults` | A per-key default can raise an alert for every key, so its alerts go to the inbox only, unless this is `true`. | `false` |

A channel takes an alert when the alert is raised, so a channel created later
is sent nothing about it. Before each send the delivery is checked again
against the channel as it is then. A channel deleted or switched off since is
not sent the alert, and neither is one whose filter no longer takes it.
`GET /control/v1/alert-settings` shows what the answering replica runs with:
its mail server and sender (never its credentials), whether the public URL is
set, its two intervals, and its `slack` block: whether it can run Add to Slack
and why not when it cannot, its Redirect URL and the two links that make a
Slack app (below). Another replica may run with different ones; the block's
`app`, the Slack app connected, is the install's. The audit log records each
change to a channel (`alert_channel.create`, `.update` and `.delete`), each
test (`alert_channel.test`) and each change to the Slack app
(`alert_slack_app.set` and `.delete`), naming the fields that changed and
never their values.

**Email.** Email needs an SMTP server, set in the gateway's environment (the
table below) and read at boot. It is never set from the dashboard, so no
administrator can send the gateway's mail through a server of their choosing,
and the password never reaches the store. An email channel lists:

- **people** on this gateway, up to 50. Each is sent only the alerts they may
  see, at their account's address, and nothing while they are not active. An
  address set with a password account is not verified (§3), and the dashboard
  marks those.
- **addresses** outside the gateway, up to 20. Each is sent every alert the
  filter takes. An address that is a person's verified address on this
  gateway is refused: add them as a person, so they are sent only what they
  may see. So is one that belonged to a person removed from the gateway,
  which would be sent nothing. An address someone only typed into their
  account, unverified, is not theirs as far as alerts go, so it can be
  listed, and nobody can narrow what it is sent by claiming it.

Each address gets one copy of an alert, however many channels list it: it
goes through the channel that takes the alert at the lowest threshold, and if
that one is disabled, deleted, narrowed or stops listing the person or address
before the copy is sent, through another email channel, made before the
alert, that still takes it and lists the same person, or the same address
(the lowest threshold first), named in the message as the connection. It ends
only when none does, and waits while one this build cannot read might. The
delivery stays listed under the channel it was first routed through. A
message goes to one recipient, in plain text:

```
Subject: Budget alert: workspace "Search" reached 90% of its monthly budget

The workspace "Search" has reached 90% of its monthly budget.

Spent:      $452.12 of $500.00 (90%)
Crossed:    75%, 90%
Period:     2026-10-01 to 2026-10-31 (UTC)
Detected:   2026-10-14 12:03 UTC

View the spend: https://gateway.example.com/spend/?ws=ws_01J9ZX4C6E8G0J2K4M6P8R0T2V&month=2026-10

-- 
You receive this as a recipient of the alert connection "Finance" on https://gateway.example.com.
To stop receiving these alerts, ask an administrator of the gateway to remove you from the connection.
```

The subject names only a workspace or the whole gateway. Anyone who can mint
a key names it, so a key's name appears only in the body, quoted, at most 60
characters, and with anything that reads as a link broken. The link is the one
this recipient may open, and only when `TOKEDEX_PUBLIC_URL` is set. Each
message's `Message-ID` is `<dlv_…@your sender's domain>`, the delivery's id,
so every attempt of one delivery is the same message. Each message also
carries `Auto-Submitted: auto-generated`.

A replica without a mail server sends no email, whatever its channels say. If
it delivers and there are enabled email channels, it warns at boot. Creating
an email channel through such a replica is refused (409
`email_not_configured`), and so is a test send through one.

**Slack.** A `slack` channel posts alerts to one channel of a Slack workspace
through a Slack
[incoming webhook](https://docs.slack.dev/messaging/sending-messages-using-incoming-webhooks):
a URL that posts to the Slack channel it was made for. That URL is the only
Slack credential the gateway keeps for a channel. It comes one of two ways:

- **Add to Slack.** An administrator picks the Slack channel in Slack,
  through the Slack app this install connected, and the gateway keeps the
  webhook Slack made. It needs an `https` `TOKEDEX_PUBLIC_URL` (§4.5) and
  the dashboard opened at it (below).
- **Pasted.** An administrator makes the webhook in Slack and pastes its URL.
  This works wherever the gateway runs, for any Slack workspace and for Slack
  for government, and it is how a gateway without an `https` public URL adds
  Slack channels. The dashboard's **Create Slack connection** drawer offers
  it as **Webhook URL**, beside **Slack app** (Add to Slack), and chooses it
  where Add to Slack cannot run.

To paste one:

1. In Slack, create an app from the dashboard's **Create a Slack app** link,
   which opens Slack's Create New App form filled in for an app with incoming
   webhooks on and no Redirect URL (`createWebhookAppUrl`, below): its
   **Create and Install** picks the Slack channel alerts should go to and
   makes the webhook. Or open an app you already have, turn its **Incoming
   Webhooks** on, and **Add New Webhook to Workspace** for that Slack channel.
2. Copy the webhook's URL from the app's **Incoming Webhooks** page
   (`https://hooks.slack.com/services/…`).
3. In the **Delivery** tab, choose **Create Slack connection**, then
   **Webhook URL**, and paste the URL. Slack does not say which of its
   channels a URL posts to, so name the gateway's channel after it.

Through the API:

```jsonc
// POST /control/v1/alert-channels
{ "kind": "slack", "name": "#finance-alerts", "url": "https://hooks.slack.com/services/T…/B…/…", "filter": { "minThreshold": 75 } }

// 201
{ "object": "alert_channel", "id": "ach_01JAB2Q8C4E6G8J0K2M4P6R8T0", "kind": "slack", "name": "#finance-alerts", "enabled": true,
  "filter": { "minThreshold": 75, "workspaceIds": null, "perKeyDefaults": false }, "email": null, /* … */ }
```

One `slack` channel posts to one Slack channel; add one for each Slack
channel alerts should reach. The URL must:

- be `https`, on `hooks.slack.com` or `hooks.slack-gov.com`, with no port,
  user name, password, query or fragment;
- have the path `/services/` and three parts of letters and digits,
  separated by `/`;
- be at most 512 characters.

It is checked when it is written and again before every send, and a refusal
names the rule it broke, never the URL. Anyone who holds the URL can post to
the Slack channel, so it is sealed with the KEK ([credential custody](../credential-custody.md)), as provider
credentials are, and never shown again, not even in part: neither the
channel, its deliveries nor the logs show any of it. A pasted channel says
nothing about where it posts; one added through Add to Slack names its Slack
channel and Slack workspace (below). To point a channel somewhere else, give
it a new `url`.

**The Slack app.** Add to Slack runs through one Slack app per install, in
the organisation's own Slack workspace. No app is shared between installs,
nothing is relayed, and the gateway never posts with a Slack token. An
administrator makes the app in Slack from `createAppUrl` in the delivery
settings, which opens Slack's Create New App form filled in from a manifest,
and pastes its Client ID and Client Secret from its **Basic Information**
page. The manifest names the app "Tokedex spend alerts", lists the Redirect
URL `<TOKEDEX_PUBLIC_URL>/alerts/slack/`, turns incoming webhooks on and
token rotation, org-wide deployment and socket mode off, and asks for one
bot scope, `team:read` (the workspace's name, email domain and icon), with
the bot user Slack requires beside a bot scope (`tokedex-spend-alerts`,
which never posts; the gateway never reads its token). Slack installs an app
whose manifest asks for a scope as it creates it (**Create and Install**),
and asks for a "Channel for webhook" there only when that scope is
`incoming-webhook`; so creating this one asks for no Slack channel. Add to
Slack's authorize URL asks for `incoming-webhook,team:read`, and Slack adds
`incoming-webhook` then, so the Slack channel is picked once, there. Without
a bot user Slack refuses that authorize page ("doesn't have a bot user to
install"), and it refuses a bot user without a bot scope, so the app cannot
ask for nothing. `createAppUrl` is given only while the public URL is
`https`, since Add to Slack needs that. An app made another way works once
that Redirect URL is added to it in Slack and its incoming webhooks are on.

`createWebhookAppUrl`, which the paste form links to always, opens the same
form for an app with no Redirect URL that asks for both scopes itself. Its
form ends in **Create and Install**, which picks the Slack channel and makes
the webhook whose URL is pasted.

```jsonc
// PUT /control/v1/alert-slack/app
{ "clientId": "1234567890.1234567890", "clientSecret": "…" }
```

- `PUT` connects the app, or replaces its credentials. Both fields are
  required every time. A Client ID is two runs of digits joined by a dot, and
  a Client Secret 16 to 128 letters and digits; a refusal never repeats
  either. With `If-None-Match: *` it connects only where no app is, refused
  409 `slack_app_already_connected` otherwise, so a connect never replaces an
  app another administrator just connected; the dashboard sends it when
  connecting, and not when replacing credentials.
- The Client Secret is sealed with the KEK ([credential custody](../credential-custody.md)), bound to this connection and
  this version of the credentials, and never shown again, not even in part.
  The reply and the settings' `app` carry the Client ID; the Redirect URL the
  app in Slack is known to list, and whether it is the answering replica's
  own; who set it and when; and `seenAs`: the app's id and Slack workspace as
  Slack named them for the channel added through it that changed last. The
  Redirect URL known is the one in force when the app was connected or given
  another Client ID, or a later one a channel was added or reconnected
  through since, which Slack redeemed only because the app lists it. New
  credentials for the same Client ID do not change it: a Redirect URL is
  added in Slack.
- Nothing checks the credentials with Slack when they are set, so a wrong
  Client Secret first shows as `credentials_rejected` (below).
- `DELETE` disconnects the app and removes the sealed secret. Channels added
  through it keep posting through their own webhooks; nothing more is added
  through it, and a round trip in flight is refused `slack_app_changed`
  unless complete had already sent its code to Slack: that one finishes, and
  its channel is written. The next `PUT` starts a new connection.
- Neither calls Slack. The audit log records `alert_slack_app.set`, naming
  `alertSlackAppSecret`, and `alertSlackApp` when the Client ID is new, and
  `alert_slack_app.delete`, naming both.

The dashboard asks for the Client ID and Client Secret in the first **Create
Slack connection** that goes through the Slack app, and its one **Continue in
Slack** connects the app (`PUT` with `If-None-Match: *`) and then starts Add
to Slack with the drawer's fields, so the Slack channel is picked once, in
Slack. A refused connect starts nothing, and nothing is connected in a tab
whose sessionStorage cannot keep the round trip. Start right after a connect
may reach a replica that has not read the commit yet and answer
`slack_app_not_connected`, so the drawer asks it once more after the first of
`SLACK_APP_RECHECK_DELAYS_MS`; refused again, the drawer asks for an app's
credentials again. A page left while the app is being connected starts
nothing once the connect answers. When a connect's answer never reaches the
page, or a server error comes without a gateway code, the
dashboard says it cannot tell whether the app was connected and reads the
delivery settings again over the next minute (`SLACK_APP_RECHECK_DELAYS_MS`),
until they show one; the drawer then stops asking for credentials, says an
app is connected now, and Continue in Slack only starts Add to Slack. After
`slack_app_already_connected` the drawer goes on through the app another
administrator connected, once Continue in Slack is chosen again. **Connect a
Slack app** on the Slack app card, while Slack channels remain with none
connected, takes the credentials alone, and after a lost answer closes as
connected once the settings show an app.

Everyone who collaborates on the Slack app can see and copy, on its pages in
Slack, the webhook URL of every channel added through it, and so post to that
channel. The app's collaborators are therefore inside the trust boundary of
every channel added through it, and the administrator who sets its
credentials chooses them for every channel added from then on: make only
people trusted with alert destinations collaborators, and keep two. Slack
removes the app from its Slack workspace when its last collaborator leaves or
becomes a guest, and removes a webhook when the Slack account that added it
is deactivated; either turns the channels concerned `http_gone`. An app is
added only to the Slack workspace it was made in, so another Slack workspace
uses pasted URLs. A Slack workspace that only lets its admins add apps needs
a Slack admin to allow the app first.

**Add to Slack.**

```jsonc
// POST /control/v1/alert-slack/installs: a new channel, every field optional…
{ "name": "#finance-alerts", "enabled": true, "filter": { "minThreshold": 75 } }
// …or a Slack channel picked again for a channel the install has
{ "reconnect": { "channelId": "ach_01JAB2Q8C4E6G8J0K2M4P6R8T0" } }

// 200, Cache-Control: no-store
{ "object": "alert_slack_install", "authorizeUrl": "https://slack.com/oauth/v2/authorize?client_id=…&scope=incoming-webhook,team:read&redirect_uri=…&state=…",
  "state": "…", "completionKey": "…" }

// POST /control/v1/alert-slack/installs/complete
{ "state": "…", "code": "…", "completionKey": "…" }

// POST /control/v1/alert-slack/installs/cancel
{ "state": "…", "completionKey": "…" }
```

1. **Start** checks that the public URL is `https` and that the request came
   to its host, that an app is connected, and the new channel's fields, the
   channel limit included, or, for `reconnect`, that the channel is a `slack`
   one whose URL is on `hooks.slack.com`. It records the round trip, bound to
   the caller, the app's connection and version, the exact Redirect URL and
   what the webhook is for, and answers with Slack's authorize URL, the
   round trip's `state` and a `completionKey`, 32 random bytes each. It
   changes nothing durable and records nothing in the audit log. The
   dashboard keeps the state and key in the starting tab's `sessionStorage`
   and sends the tab to Slack.
2. In Slack the person picks a Slack channel and allows the app. To pick a
   private channel they must be a member of it. Slack shows `incoming-webhook`
   as the "Channel for webhook" picker, and `team:read` under **Review app
   permissions**, which `incoming-webhook` alone leaves empty. Slack sends the
   browser to `/alerts/slack/?code=…&state=…`, a static dashboard page that makes no
   request and writes nothing on the server. It checks that the state is the
   one this tab started, keeps Slack's code in the tab's storage, and replaces
   itself with `/alerts/?tab=delivery`, whose URL carries no value.
3. **Complete**, sent by the Alerts page with the session, its CSRF token and
   "Confirm it's you", uses the round trip up, redeems the code with Slack
   (`oauth.v2.access` on `slack.com`, the Client Secret sent by HTTP Basic,
   the same Redirect URL), and writes the channel as a pasted one is written.
   A new channel is `alert_channel.create`, answered 201, named after the
   Slack channel unless start was given a name. A reconnect is
   `alert_channel.update` naming `alertDestination`, answered 200; the
   channel keeps its name, `enabled` and filter.

Slack lands on a page that writes nothing because its redirect is a
cross-site `GET`: it carries no `SameSite=Strict` session cookie and no CSRF
token, and no `GET` on this gateway writes. Every write happens in a
control-plane `POST`, behind the same Host, Origin, CSRF, session and
"Confirm it's you" checks as any other alert change.

The round trip finishes only in the tab that started it. Its record is kept
under the SHA-256 of the state and holds only the SHA-256 of the completion
key, which start returned once, in its same-origin reply, and which never
enters a URL. Complete and cancel need the key. A state read from a proxy's
access log or a browser's history is no use without it, and neither is a code
someone got by allowing the app themselves. A link to the landing page or to
the Alerts page opened in any other tab finds no key there, and the dashboard
sends nothing. The code itself is another matter: Slack ties it only to the
app and the Redirect URL, not to the round trip (the app has no PKCE, which
cannot be turned off again in Slack once on). An alert administrator who
reads a code from that log line before the starting tab finishes can redeem
it through a round trip of their own, adding the Slack channel the other
person picked as a channel of theirs. Do not log the query string of
`/alerts/slack/` at a reverse proxy. The record lasts 10 minutes, as Slack's code does, and is used
once: complete uses it up before calling Slack. Anything but the caller's own
live round trip with its key (unknown, used, expired, another person's, or
the wrong key) is answered alike, 410 `slack_install_expired`, and uses up
nothing; another person's round trip, or the wrong key, is logged once,
without values.

- Start needs "Confirm it's you" with 5 minutes of its 10-minute window left,
  so the confirmation comes before the trip to Slack. Complete needs 75
  seconds left, judged before the round trip is read, so a confirmation
  reruns it with the same code. A complete less than 3 minutes 45 seconds
  after start never asks again. Once the Client Secret is open, complete
  needs 45 seconds left again before it asks Slack: a key that took longer
  to open it uses the round trip up (`slack_install_expired`) with nothing
  made in Slack, rather than leave a webhook the commit would refuse.
- Cancel needs no fresh sign-in: it only uses up the caller's own round trip,
  presented with its key, and answers 204 whatever it finds. The dashboard
  cancels a round trip that Slack's cancel or refusal for it came back with
  (its own state), and one that a new start in the same tab replaces. An
  answer with another round trip's state, or none, leaves the tab's own
  waiting, so a stray link opened in that tab cannot end it. One left in
  Slack expires, and no one else can finish it.
- Before Slack is asked, complete checks that the app, its credentials and
  the Redirect URL are as start left them (`slack_app_changed`), that the
  channel limit still has room, and for a reconnect that the channel's URL
  was not replaced since (`write_conflict`). Once the code is sent, the
  channel is written even if the browser has gone.

From Slack's reply the gateway reads only the webhook's URL, sealed as a
pasted one is, and, for display, the Slack channel's name and id, the app's
id and the Slack workspace's name. It never reads in, keeps, logs or revokes
the bot token Slack returns, any user token, the Slack workspace's id or the
webhook's configuration URL: the last two carry parts of the webhook URL. It
never revokes the token or removes the app either, since Slack removes every
webhook a revoked token made, and every channel added through the app may
share one. The URL must pass the rules above and be on `hooks.slack.com`.

A channel added or reconnected through Add to Slack has a `slack` block in
its view, which never holds anything of the URL: `channelName`, `teamName`
(the Slack workspace), `manageUrl` (the app's incoming webhooks in Slack) and
`currentApp` (added through the app connected now). A `url` given to `PATCH`
sets it to `null`, since a pasted URL may point anywhere; a change of only the
name, `enabled` or the filter keeps it.

Any `slack` channel can be reconnected, a pasted one included, which then
posts to the Slack channel picked in the app's Slack workspace. Add to Slack
runs on commercial Slack only, so a channel on `hooks.slack-gov.com` is
refused (`validation_failed` on `reconnect`) and is given a new pasted URL
instead. The webhook a reconnected or deleted channel used stays in Slack:
the gateway never removes one there.

| Code | Status | When |
| --- | --- | --- |
| `slack_install_unavailable` | 409 | `reason` says why: `TOKEDEX_PUBLIC_URL` is unset (`public_url_unset`) or not `https` (`public_url_not_https`), or start came to another host than the public URL's (`not_public_address`), such as a loopback name. |
| `slack_app_not_connected` | 409 | Start found no Slack app. |
| `slack_app_already_connected` | 409 | `PUT /alert-slack/app` with `If-None-Match: *` found an app already connected; nothing was replaced. |
| `slack_app_changed` | 409 | The app was disconnected or its credentials set again, or the public URL changed, while the person was in Slack. |
| `slack_install_expired` | 410 | The round trip is not the caller's own live one, presented with its key; or complete used it up when the sign-in would not outlast the exchange once the Client Secret was open. |
| `slack_install_failed` | 502 | Slack refused the exchange or answered with nothing usable. `reason` is `code_rejected`, `redirect_mismatch`, `credentials_rejected`, `wrong_workspace` (the app belongs to another Slack workspace), `no_webhook` (Slack made none: the app's incoming webhooks may be off), `refused`, `unreachable` (not retried: the code is single-use) or `malformed_reply`. |

From the moment Slack returns a webhook, any refusal or fault (another
create took the last slot, a reconnected channel changed at commit, a URL the
rules refuse, a key that cannot seal, a sign-in that ran out before the
commit) keeps its code and adds `slackWebhookLeft: true` and `manageUrl`, and
the dashboard says where to remove the webhook, never asking for "Confirm
it's you" to send complete again, since the round trip is used up. After `unreachable`, or a reply that could not be read,
whether Slack made one is unknown, and the dashboard says that too.
A complete whose answer never reaches the page (the request failed, its
body could not be read, or a 5xx came without the gateway's error envelope,
as a proxy's timeout does) may have saved the channel, or may still: the
exchange takes no signal from the request, so complete goes on once the
browser has gone, and the gateway allows complete 75 s in all
(`SLACK_INSTALL_COMPLETE_MARGIN_MS`). The dashboard says it cannot tell and
that the gateway may still be saving the channel, and reads the channels
again at once, then 10, 30 and 90 s after the failure
(`SLACK_INSTALL_RECHECK_DELAYS_MS`), so the last read comes after that
allowance even for an answer lost at once. Check again reads them at any
time; it shows while its read is under way and says when the channels were
last read, so a read that changed nothing still shows. It does not invite a
retry: each round trip makes a webhook and a channel of its own, so choosing
Create Slack connection again would add a second one, and its words say to
wait out the reads before doing so, and only then to look in Slack for a
webhook the gateway did not keep.

A `slack` channel is sent every alert its filter takes, as an address outside
the gateway is. Everyone in the Slack channel reads it, whatever they may see
on the gateway, so choose the Slack channel, and the filter's workspaces, with
that in mind.

The alert in the email above reads in Slack like this:

```
Budget alert: workspace "Search" reached 90% of its monthly budget
The workspace "Search" has reached 90% of its monthly budget.

Spent                          Crossed
$452.12 of $500.00 (90%)       75%, 90%
Period                         Detected
2026-10-01 to 2026-10-31 (UTC) 2026-10-14 12:03 UTC

[ View spend ]

Sent through the alert connection "#finance-alerts" of the Tokedex gateway at https://gateway.example.com.
```

- The notification text and the message's heading are the email's subject.
- An alert about a key adds the key's name, quoted and shortened as in an
  email.
- **View spend** opens the month on **Spend & budgets** (§8), filtered to what spent. It
  is there only when `TOKEDEX_PUBLIC_URL` is set, and opening it still needs
  a sign-in, which shows only what that person may see.
- Every part is plain text, never Slack's own markup, so a name cannot mention
  anyone (`<!channel>`), format the message or make a link.

A message never carries a budget's note, a key holder's name or address, a
token, prompt text, or how the spend was made up.

A send is one POST of JSON to the URL. It never follows a redirect and never
reads the reply's body: only the status counts. It does not go through a proxy
named in the environment (`HTTPS_PROXY`), so the gateway must reach Slack
directly. So must Add to Slack's code exchange, which needs `slack.com:443` as
well as the webhook hosts, and keeps to a send's time limits. Once the
incoming webhook is removed in Slack, or its Slack channel is archived or
deleted, Slack answers 404 or 410: the delivery fails as `http_gone` and is
not retried. Reconnect the channel, or add a new incoming webhook and give the
channel its URL.

`PATCH` changes only the fields it names. A `url` it is given always replaces
the stored one, since a sealed URL cannot be compared. Lists of people and
addresses are replaced whole, and a `filter` keeps the fields it leaves out.
The dashboard warns when whoever last set a channel's destination or
recipients no longer administers alerts.

**Send test.** `POST /control/v1/alert-channels/:channelId/test` (the
dashboard's **Send test**) sends a test through the channel as it is stored,
at once. An email channel's recipients, and a `slack` channel, each get a
message that says it is a test and carries no spend. It needs no fresh
sign-in. The reply carries `channel`, the channel as the test went through
it (as a read of the channel answers, each person's address and status as
the test was addressed), beside each recipient's result.

- It is recorded in the audit log before anything leaves, so a journal that
  cannot record it stops it.
- Test emails have their own two connections to the mail server, so a test
  to a long list never holds up a delivery. A recipient whose message has not
  started when the 20 seconds run out is reported as not reached, and is
  never sent it later.
- Each channel takes one test every 30 seconds across all replicas. An extra
  test returns 429 `test_send_throttled` and `Retry-After`. The cooldown starts
  afresh once the channel is changed, so a URL or recipients just replaced
  can be tested at once.
- It answers within 20 seconds.

The reply is coarse on purpose. Each recipient is `sent`, `failed` or
`skipped`, any failure to reach a host is `unreachable`, and a reply is its
status class (`2xx`, `4xx`). The exact code goes to the gateway's log.

The dashboard shows the result on the channel's card only while it lists
the channel as the test went through it: the same `updatedAt`, which every
change to the channel moves (its name or filter included, since a channel's
view does not say whether its destination changed), and, for an email
channel, each person's address and status, which change without a write to
the channel. A change made in another session hides it only once the page
reads the channels again, as it does after each change made on it and on
reload. A test sent from a card the page had not caught up with, or from the
Add to Slack notice after the channel changed, makes it read them again, so
the card shows the result. A test still under way when a save of its channel
ends is shown nowhere, and a save that fails takes the result off the card
and reads the channels again, since a failure may be an answer lost after
the gateway saved. The result also goes when the page is left or reloaded.

**Delivery and retries.** Alerts are delivered at least once:

- Every replica looks for due deliveries every 5 seconds by default, and at
  once when it raises an alert.
- It sends four at a time, and at most two of one channel at once, so a
  receiver that hangs leaves the other two to the rest.
- Each claim is a two-minute lease on the store's clock. A replica that stops
  mid-send leaves its delivery to be sent again once the lease ends, under
  the same id.
- A mail system that deduplicates on `Message-ID` sees one message. Slack
  does not deduplicate, so a send cut off after Slack took the message can
  post it twice.

Before each send, the delivery is checked again:

- The channel is read afresh. One deleted or switched off since cancels the
  delivery, and a filter that no longer takes the alert skips it.
- A person taken off the channel is not sent it.
- A person disabled since, or who may no longer see the alert, is skipped.
- An address that is now a person's verified address is judged as that
  person; one whose person was removed from the gateway is skipped.

| What happened | Slack | Email | Then |
| --- | --- | --- | --- |
| Sent | A 2xx reply | The server accepted it | Done |
| Worth another try | 408, 425, 429, 5xx; no connection, DNS, TLS or a timeout | A 4xx reply; no connection or a timeout | Retried |
| Refused | 3xx (a redirect is never followed); 404 or 410 (the incoming webhook or its Slack channel is gone); any other 4xx; a URL the rules above refuse | A 5xx reply | Not retried |

The retry delay starts at 30 seconds and triples each time (90 s, 4.5 min,
and so on), up to 2 hours before the 20% jitter. The gateway waits longer
when the receiver's `Retry-After` requires it. The delivery expires after
10 attempts or 24 hours after the alert was raised, whichever comes first.

Some faults are the replica's own, not the receiver's:

- its key-encryption key cannot open a `slack` channel's URL;
- the mail server refuses its credentials;
- it cannot load its mail library;
- it is shutting down.

These hand the delivery back without counting an attempt, for another replica
or a later try. A Slack message waits at most 5 seconds to connect, 10 for the
reply's headers and 15 in all. An email waits at most 10 seconds to connect,
10 for the server's greeting and 30 for the message, counted from when the
delivery was taken up. The mail library is handed no more messages than it
has connections, so none waits in its queue: a message cut off at its limit
may still arrive, as any that times out may, and its retry carries the same
`Message-ID`.

Each delivery's state is in the dashboard: in a channel's **Recent
deliveries**, and in the alert's drawer for administrators. Through the API it
is under `…/alert-channels/:channelId/deliveries` and
`…/alerts/:alertId/deliveries`. A delivery's `status` is `pending`,
`sending`, `sent`, `failed`, `skipped` or `cancelled`. It also carries its
attempts, its last error as a code (any failure to reach a host is
`unreachable`), and the last reply's status class. An open list is read again
while a delivery in it is on its way, with `X-TOKEDEX-Passive: 1`, so it does not
keep the session alive.

Log lines (`[tokedex] spend alerts: …`) name a channel by its id alone.
They never name a Slack URL or any part of it, an address, a header or
anything a receiver replied. A channel that starts failing is warned about
once, until a send through it succeeds again. Give-ups
are counted in at most one line per channel an hour, those of a delivery left
waiting a day included (logged by the replica whose poll ended it), and a
count still waiting is logged once its hour is up even if nothing else gives
up.

**Limits.**

- An install has at most 10 channels.
- An email channel lists at most 50 people and 20 addresses, and a filter at
  most 50 workspaces.
- One evaluation pass records at most 500 crossings and 2,000 deliveries; the
  rest wait for the next pass.

**Environment.** These variables are read once at boot, from the gateway's own
environment. A malformed value refuses the boot, with an error that names the
variable and never its value. A blank value counts as unset.

| Variable | Meaning | Default |
| --- | --- | --- |
| `TOKEDEX_SMTP_URL` | The SMTP server as one URL: `smtp://user:password@host:port` (STARTTLS), or `smtps://…` (TLS from the start). Percent-encode reserved characters in the user name or password. No path, query or fragment. Set it or `TOKEDEX_SMTP_HOST`, not both. | unset: no email |
| `TOKEDEX_SMTP_HOST` | The SMTP server's host name or IP address, without a scheme or port, instead of the URL. | unset |
| `TOKEDEX_SMTP_PORT` | Its port. | `587` |
| `TOKEDEX_SMTP_USER`, `TOKEDEX_SMTP_PASSWORD` | Its credentials: both or neither. Never displayed or logged. | unset: none |
| `TOKEDEX_SMTP_FROM` | The sender, `alerts@example.com` or `Spend Alerts <alerts@example.com>`. Required when a server is set. Its domain names every `Message-ID`, and is the name the gateway greets the server with unless `TOKEDEX_PUBLIC_URL` names a host. | none |
| `TOKEDEX_SMTP_TLS` | `implicit` (TLS from the first byte), `starttls` (upgraded, and refused when the server cannot), or `none`. `none` with credentials is allowed only to a loopback host. An `smtps://` URL is always `implicit`. | `implicit` for `smtps://` or port 465, otherwise `starttls` |
| `TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS` | How often this replica evaluates budgets: 1000 to 3600000, or `0` for never on this replica. | `15000` |
| `TOKEDEX_SPEND_ALERTS_DELIVERY_INTERVAL_MS` | How often this replica sends what is due: 1000 to 3600000, or `0` for never on this replica. | `5000` |

Slack needs no variable: its channels, and the Slack app Add to Slack runs
through, are set in the dashboard. `TOKEDEX_PUBLIC_URL` (§4.5) puts links
into emails and Slack messages, and Add to Slack runs only while it is
`https`, since the Slack app's Redirect URL is on it. The key-encryption key
(`TOKEDEX_KEK_*`) seals each `slack` channel's URL, and the Slack app's
Client Secret, as it seals provider credentials. `TOKEDEX_REPLICA_ID` names
the replica that raised an alert or holds a delivery. The startup banner
prints what this replica runs with, for example:

```
spend alerts: email via smtp.example.com:587 (starttls) from alerts@example.com, credentials not displayed; Slack by pasted webhook or Add to Slack; evaluates every 15 s; delivers every 5 s
```

Without an `https` public URL the Slack part reads `Slack by pasted webhook
only (Add to Slack needs an https TOKEDEX_PUBLIC_URL)`.

A gateway started with `--config` has no budgets and so no alerts. It warns
when these variables are set.

## 8. Spend report

The spend report is what was spent in one calendar month (UTC), by workspace,
key, person or model. Every amount is the gateway-accounted cost (§7), not a
provider invoice. A call charged from a bound because usable usage/cost was
unavailable, such as a cancelled stream, is counted as estimated. It reads
the spend ledger, not traces, so it counts every call and works with
observability off.

```
GET /control/v1/workspaces/spend-report?period=2026-09&groupBy=workspace
GET /control/v1/workspaces/:workspaceId/spend-report?period=2026-09&groupBy=model&format=csv
```

The first covers every workspace whose spend the reader may read
(`spend.read`) and leaves the others out; the second needs `spend.read` on
that workspace. A workspace developer's `spend.read` covers only their own
keys, so both routes show a developer those keys alone: every row and total
is their keys' spend, never the workspace's or a colleague's.

| Parameter | Meaning | Default |
| --- | --- | --- |
| `period` | The month, `YYYY-MM`. The breakdown is kept 13 months; an older month is refused with 400, and so is a month that has not begun. | The current month |
| `groupBy` | `workspace` (the first route only), `key`, `person` or `model`. | `workspace` on the first route, `key` on a workspace's |
| `keyId` | With `groupBy=model` only: that one key's models. A key the route does not reach, one outside the workspace, or one the reader may not read (a colleague's, to a developer) answers 404, as an unknown key does. | none |
| `format` | `json` or `csv`. | `json` |

What a row is, by grouping:

- **`workspace`**: a workspace that made calls in the month.
- **`key`**: a key of a workspace the report covers. On the first route each
  row also names its workspace.
- **`person`**: a key's holder, across workspaces on the first route. The keys
  nobody holds make one "Workspace keys" row per workspace.
- **`model`**: for a reader of everything the total adds up (the
  organisation's spend, or whole workspaces), the public model id requests
  named, the id a model's budget binds, read from each model's own counters
  (§7) and across workspaces on the first route; `modelIds` is then
  `"public"`. A key's drill-down (`keyId`), and a developer's report of their
  own keys, name the `provider/model` each call was billed as instead
  (`modelIds: "billed"`): no counter holds a key's spend by public model.

**Every grouping adds up to the same total.** On the first route the total is
the organisation's spend when the reader may read it, and otherwise the sum of
the workspaces the report covers; on a workspace's route it is that
workspace's. For a developer, a workspace's spend is their own keys' there.
Spend that no row accounts for is one last row, `kind: "other"`, shown only
when it is not zero: "Outside workspaces" (playground keys, which belong to no
workspace), "Other keys" (playground keys, removed keys, and keys the reader
cannot see; in the person grouping a person's playground spend is counted
there, not on their row) or "Model not reported" (calls that named no model,
which cost nothing). The report counts calls, not budget changes: every amount
in it is what calls cost, so an adjustment to a budget
(`POST /control/v1/budgets/:id/adjustments`), a credit or a correction, changes
what that budget has left and never a row or the total.

```jsonc
{
  "object": "spend_report",
  "period": "2026-10",
  "periodStart": "2026-10-01T00:00:00.000Z",
  "periodEnd": "2026-11-01T00:00:00.000Z",
  "current": true,
  "groupBy": "key",
  "keyId": null,
  "modelIds": null,
  "days": ["2026-10-01", "2026-10-02", /* … */ "2026-10-13"],
  "compare": { "period": "2026-09", "from": "2026-09-01T00:00:00.000Z", "to": "2026-09-14T00:00:00.000Z", "likeForLike": true },
  "data": [
    { "group": "01J…", "kind": "line", "name": "claude-code", "workspaceName": "Platform", "keyId": "01J…", "keyKind": "personal", "calls": 1180, "costUsd": "36.120000", "previousCostUsd": "31.700000", "daily": ["2.400000", "3.150000", /* … */] /* … */ },
    { "group": "other", "kind": "other", "name": "Other keys", "calls": 30, "costUsd": "2.180000", "previousCostUsd": "1.400000", "daily": ["0.000000", "0.410000", /* … */] /* … */ }
  ],
  "total": { "group": "total", "kind": "total", "name": "Total", "calls": 1210, "costUsd": "38.300000", "previousCostUsd": "33.100000", "daily": ["2.400000", "3.560000", /* … */] /* … */ },
  "projectedCostUsd": "91.330000",
  "coverage": { "calls": 1210, "pricedCalls": 1204, "unpricedCalls": 6, "estimatedCalls": 12 }
}
```

A row (and the total) carries:

| Field | Meaning |
| --- | --- |
| `group`, `kind`, `name` | The row's stable id within the grouping (a key row's is its `keyId`); `line`, `other` or `total`; and its label, which the CSV uses too. |
| `workspaceId`, `workspaceSlug`, `workspaceName` | The row's workspace, or `null`. |
| `keyId`, `keyName`, `keyKind` | The row's key, or `null`. API keys have `keyKind` `personal` or `workspace`. |
| `userId`, `person`, `heldBy` | The key's holder (id and name) and a workspace key's "Held by" note, each `null` when there is none. |
| `model` | `provider/model`, or `null`. |
| `calls`, `unpricedCalls`, `estimatedCalls` | Calls in the month, those that used a model with no price, and those whose cost was estimated. The per-model counters do not split the last two, so in the `model` grouping they are `null` on every row but the total. |
| `inputTokens`, `cachedInputTokens`, `outputTokens` | Token sums. |
| `costUsd` | The month's spend, in USD with six decimals (rounded down), as every amount in the JSON. |
| `previousCostUsd` | The same row's spend in the `compare` window, or `null` when it spent nothing then or there is no comparison. |
| `daily` | The spend on each day of `days`. |

- **Coverage** counts the calls, how many were priced, how many used a model
  with no price (recorded at $0, §7) and how many were estimated: charged
  a conservative estimate because usable usage/cost was unavailable (§7). Setting
  a price later does not recalculate those earlier calls. Coverage is the
  total's, so it reads the same in every grouping.
- **Comparison.** `compare` names the window `previousCostUsd` covers: for the
  current month, the same days of the previous month (`likeForLike: true`);
  for a closed month, the whole previous month. When the previous month began
  more than 400 days ago, past the 13 months the breakdown is kept, some of
  its days are gone, so there is no comparison: `compare` is `null`, and so
  is every `previousCostUsd`.
- **Projection.** For the current month, from its 3rd day,
  `projectedCostUsd` is the month to date scaled to the whole month. Otherwise
  it is `null`.
- **Days.** `days` runs through today in the current month and covers a closed
  month whole.

The CSV has one line per row, the `other` row included, and no total or
coverage line, so its calls, tokens and cost add up to the total. It writes
`cost_usd` and `previous_cost_usd` to the nano-dollar (nine decimals), so the
cost column adds up exactly, where the JSON's six-decimal rows can fall short
of its total by up to a millionth a row. In the `model` grouping
`unpriced_calls` and `estimated_calls` are empty (`null` in the JSON): those
two are counted in the total and coverage only. The columns are `period`,
`name`, `workspace_id`, `workspace_slug`, `workspace_name`, `key_id`,
`key_name`, `key_kind`, `person`, `held_by`, `model`, `calls`,
`unpriced_calls`, `estimated_calls`, `input_tokens`, `cached_input_tokens`,
`output_tokens`, `cost_usd` and `previous_cost_usd`, and the file is named
`spend_<workspace-slug>_<YYYY-MM>_by-<group>.csv` (`all-workspaces` in place
of the slug on the first route).

In the dashboard the report is the **Spend & budgets** page (`/spend/`), for
the workspace chosen in the sidebar or, with **All workspaces**, the
organisation; it needs `spend.read` there, and a developer's shows their own
keys. On a one-person install it is the same page, for the Default workspace, by key or model. It
offers the current month and the 12 before it, charts each day's spend for the
five largest rows and the rest, and shows the change from the comparison
window when there is one and, for the current month, the projection. Above
it, the workspace's budget (or, with **All workspaces**, the organisation's)
is shown as a meter: the one nearest its limit when it has several windows.
In a workspace the report has a row per key, person or model, each with its
budget, and a key row opens that key's models; beneath it are the budgets
that apply there. With **All workspaces** each workspace's spend is beside
its own budget (the `workspace` grouping), a workspace row opens that
workspace's report for the same month, and the budgets on a person or a
model across every workspace follow. **Export CSV** downloads the view on
screen. The individual calls are on the
Usage page when observability is on. A developer's workspace Overview gives no
figure for the workspace's own spend, only its budget's percentage when it has
one: its view's `spend.spent` and `spend.calls`
(`GET /control/v1/workspaces/:id`, and the list) are `null` for a reader who
does not read that spend.

## 9. Offboarding and disabling

**Disabling** a person (`POST /control/v1/users/:userId/disable`) is
reversible and changes no key: their sessions end, and their personal keys,
personal access tokens and the admin keys whose secret they hold stop working
until they are enabled again. They hold an admin key's secret if it was
shown to them: they minted or last rotated the key, signed in or with a
personal access token, or did so through an admin key whose secret they held
at the time, so a key rotated with its own secret stays theirs.

**Offboarding** is terminal and runs from a reviewed plan:

1. `GET /control/v1/users/:userId/offboarding` returns the plan: every key the
   person could still act through, and a `planDigest`.
   - Their **personal keys** (`personalKeys`): revoke (the default), or
     transfer to a workspace key in the workspace the key is in, which keeps
     its id, usage history and conversations and rotates its secret.
     `transferTargets` gives the `owner` a transfer sends as its `to`
     (step 2), one for each open workspace they hold personal keys in.
   - Their **personal access tokens** (`personalTokens`): always revoked.
   - The **admin keys** they created or were shown the secret of, and every key
     minted or revealed through one of those, transitively
     (`automationKeys`): rotate (the default; the new secret is shown to you
     once), revoke, or keep, which is not offered for an admin key whose
     secret they could hold: that key stops with them (§10.1), so rotate it
     to keep it working. Left alone, these are how someone keeps access
     after leaving.
   - **Other people's keys** they created or offered (`othersKeys`): kept by
     default, or revoked, never rotated, because their secret is their
     holder's alone.
   - Their roles (`roles`), and where each came from.

   `notes` puts the plan in words for whoever reviews it.
2. `POST /control/v1/users/:userId/deprovision` with
   `{"planDigest": "…", "keys": {"<keyId>": {"action": "transfer", "to": {"kind": "service", "workspaceId": "ws_…"}, "grace": "1h"}}}`.
   A key left out takes its row's default. A rotated or transferred inference
   key's old secret ends now, after `1h` or after `24h`; it ends now by default
   when the person could hold it, and a management key's always ends now. If
   anything the plan covered has changed, on any replica, the request is
   refused with 409 `plan_stale`; review it again.

In the one commit that applies it, the person's roles are removed, their
sessions end, their identity links become tombstones that keep JIT from
re-creating them, their password and reset link are erased, their address is
freed for a new account, and the invites they issued are revoked. It cannot be
undone. Offboarding needs a stepped-up session. In the dashboard, the new
secrets of the keys it rotates are shown once, on the last step: **Done**
waits until each is copied, closing the wizard before then asks first, and
nothing closes it while the offboarding is being applied.

`PUT /control/v1/users/:userId/role-assignments` takes `assignments`, at
most 64 `{ role, scope?, expiresAt? }`, and replaces the roles its caller
manages with them: a role the caller manages that no assignment names (by
role and place) is removed, unless an identity provider keeps it in sync at
sign-in. With `places`, at most 64 `{}` (the organisation) or
`{ workspaceId }`, it replaces the caller's roles in those places alone,
every assignment must be in one of them, and each must be a place the caller
administers. With `expected`, at most 256 `{ id, expiresAt }`, it first
checks, in the write itself, that the roles it would replace are exactly
those, each with that end, and otherwise refuses with 409 `write_conflict`
and changes nothing: read the person again and retry. The dashboard sends
all three.

A workspace admin can remove someone's role in their workspace, or change
when it ends (`PUT /control/v1/users/:userId/role-assignments`); disabling
and offboarding the person are the organisation's. Ending, removing or
narrowing a role stops the admin keys whose secret the person holds and whose
permissions they no longer all hold (§10.1). The reply names those you can
read in `adminKeysStopping`, each with its `keyId`, `name`, `workspaceId` and
`stopsAt` (now, or when a role the change leaves them ends); it is left out
when the change stops none.

## 10. Automation

### 10.1 Admin keys

An admin key (`tokedex_mk_`) calls the control plane with a fixed set of grants,
never more than whoever minted it holds. Mint one with
`POST /control/v1/management-keys`, giving it a `name` and either a `preset`
(with the `scope` it requires) or explicit `grants`; minting needs
"Confirm it's you". A workspace's admin key names its workspace twice, as its
owner and as its scope:

```
POST /control/v1/management-keys
{"name": "support-automation", "preset": "workspace-admin",
 "owner": {"kind": "service", "workspaceId": "ws_…"},
 "scope": {"workspaceIds": ["ws_…"]}}
```

An organisation's admin key names no owner, and its presets need no scope:
`{"name": "finance-export", "preset": "finance"}`. Explicit `grants` take the
place of `preset` and `scope`, and each statement carries its own scope, `{}`
for install-wide:
`{"name": "usage-export", "grants": [{"permissions": ["usage.read"], "scope": {}}]}`.
A workspace's key with explicit grants names its owner as above and scopes
every statement to its workspace (`{"workspaceIds": ["ws_…"]}`).
`GET /control/v1/permissions` lists every permission and preset, with the
scope a preset requires. Set the expiry with `expiresIn` (`1d`, `7d`, `30d`,
`90d`, `1y` or `never`) or `expiresAt`, an ISO-8601 time. Naming neither
leaves an organisation's key without an expiry. A workspace's key that names
neither, or asks for `never`, gets 90 days; ask for `1y` for the longest it
may live. The reply's `adjustments` list any change the gateway made to the
expiry, such as a workspace key's limits below.

- **A workspace's admin key**: owned by the workspace
  (`"owner": {"kind": "service", "workspaceId": "ws_…"}`), scoped to that
  workspace and nothing wider, when it is minted and at every change after
  (`admin_key_scope`). The presets are `workspace-admin`,
  `workspace-key-manager` and `workspace-viewer`. It expires after 90 days
  unless you choose, lives at most a year, and never outlives the key that
  minted it. Workspace admins mint these for their own workspace. It is
  revoked when the workspace is archived.
- **An organisation's admin key**: owned by no workspace, with the
  organisation-wide presets (`admin`, `key-manager`, `viewer`, `auditor`,
  `finance`, `operator`, `credential-admin`). `finance` reads spend, usage,
  budgets, prices and the workspaces, and changes nothing, so its dashboard
  session can open **Spend & budgets** (§8).

An admin key works only while the person who holds its secret can use it. That
is whoever was shown its current secret, when it was minted or last rotated,
from their session or through an admin key whose secret they held (§9). It
stops while they are disabled or offboarded, and while they no longer hold
every permission the key has: when the role that gave them those ends
(`accessEndsAt`), is removed, or is narrowed, as when a workspace admin
becomes a workspace viewer or an org Admin a Member. It works again if they
get them back. A key whose permissions they still hold keeps working, such as
a `workspace-viewer` key held by a workspace viewer. When a key is minted for
someone who holds its permissions only until a role of theirs ends, its expiry
is brought in to then, and the adjustment says so; an expiry is never
extended, so such a key ends then whoever holds it. To keep a key working
without them, rotate it: the new secret is shown to whoever rotates it, who
then holds it. While its holder cannot use it, a key is rotated only with
`"grace": "now"`, so their old secret ends with the rotation, and a rotation
that hands its secret to someone else is refused a grace that would outlast
the holder's role. An old secret in its grace keeps working, but reveals no
new secret: it mints no key with one, and rotates or transfers none (403
`permission_denied`), because the key no longer records who holds it; use the
key's current secret for those. A key whose current secret no person was
shown (the master key minted or last rotated it, or it was revealed through
such a key, whoever holds that key now) stops only when it expires or is
disabled or revoked. A personal access token
instead acts with whatever its owner may do at the time (§10.2). None of this
applies to API keys: a workspace key a contractor made keeps working
after their role ends or they leave.

An admin key can be exchanged for a dashboard session
(`POST /auth/v1/session`), which ends after an hour idle or 12 hours in all, and
ends at once when the key is changed in any way (rotated, disabled, revoked or
edited) or suspended. Enabling the key does not bring it back: exchange the
key for a new session. A key never passes
"Confirm it's you", so admin-grade actions stay with people. Some permissions
(the sign-in settings, identity-provider bindings, applying a policy file) are
never held by a key at all.

### 10.2 Personal access tokens

A personal access token is an admin key that acts as the person who holds it,
for their own scripts. It is minted only by that person, from their own
stepped-up session (`POST /control/v1/management-keys` with `"personal": true`,
or a CLI sign-in, below), with grants no wider than theirs. It must expire within 90 days, and a person
holds at most 10. The dashboard offers each preset where the person holds all
of it: an install-wide preset (Viewer, Finance) where they hold it
install-wide, and a workspace preset (Workspace admin, Workspace key manager,
Workspace viewer) in the workspaces where they hold it, or, for a developer,
for their own keys there, with what they hold workspace-wide (the workspace
itself, its budgets) kept workspace-wide in the token's `grants`. The
drawer starts on the least of them. A Member with no workspace role holds none
a token can carry, and an org role is what lets anyone hold tokens at all. For someone with an identity linked at an authoritative
provider, a token works only while every such identity has signed in within
the last 14 days, so removing them at the provider stops their tokens too.
Offboarding always revokes them.

A token also ends whenever the sessions of the person who holds it are all
ended: at a new password, a reset link being used, a sign-out everywhere
(`DELETE /control/v1/users/:userId/sessions`) or Sign everyone out. Without
this, a token minted by whoever those are meant to lock out would keep their
access. It is revoked in the same commit, with the reason `policy`. Signing out
one session or the person's other sessions leaves tokens alone, and disabling
only pauses them (§9). API keys and admin keys carry on through all of
these, because apps may depend on them, so the dashboard says how many the
person still holds and links to where they can be revoked.

### 10.3 CLI sign-in

`tdx auth login` signs the CLI in without anyone pasting a key: a device
authorization in the shape of RFC 8628. The CLI makes a 32-byte secret and
starts a request (`POST /control/v1/cli-sign-in/start` with the secret, a
token name and a lifetime of `1d`, `7d`, `30d` or `90d`). The gateway keeps
only the secret's digest, under an eight-letter user code such as `WDJB-MJHT`,
for ten minutes, with the network (/24 or /48) the request came from.

The start reply names the page to open, `verificationUri`: `/cli-sign-in` on
the public URL, or on the loopback address the CLI used when there is none.
It is never built from the CLI's `--host`, which may be another address for
the same gateway: single sign-on comes back only to the public URL, and a
round trip begun on any other origin fails there for want of its state
cookie, landing the person on `/` instead of the page they started from.
The one exception is the CLI's: when the page and `--host` are both loopback
addresses on different ports, they are different listeners, and the CLI
opens `/cli-sign-in` on `--host`. That is a port-forward on another port,
where the public URL's port may hold a second local gateway; single sign-on
cannot complete there, but a password sign-in can.

The person opens `/cli-sign-in` in the dashboard, signed in as themselves,
types the code, and reads the request (`POST /auth/v1/cli-sign-in/lookup`):
the name the CLI gave, when and from which network it asked, whether that is
the browser's network, the lifetime, and anything that would refuse it, such
as holding 10 tokens already. They approve or deny it
(`POST /auth/v1/cli-sign-in/decide`). Approving needs Confirm it's you
(§4.3); denying does not. Only a person's own session decides: a master-key
or admin-key session cannot. An approval is bound to that session until the
confirmation's ten minutes run out or the session ends, whichever is first,
and later activity never extends it.

The CLI asks every seven seconds (`POST /control/v1/cli-sign-in/redeem`
with the code and the secret). Start and redeem take no credential, cookie or
Origin, and count against the per-address sign-in limit. A wrong secret
consumes nothing. On the first redemption after approval, the gateway marks
the request used, judges the bound session again (live, the same person, the
mint's guard), and mints a personal access token as that session, through the
same path as the Access tokens drawer: its stored grants are everything the
person holds then, less session-only permissions, and its description names
the network the request came from. The reply carries the token once. Nothing
is minted for an approval nobody redeems, and no token is stored in the
request.

The token is an ordinary personal access token (§10.2): listed under
Account → Access tokens, narrowed at once by a demotion, ended by a sign-out
everywhere, a new password or offboarding. `POST /control/v1/me/revoke`
revokes the personal access token presenting it, whatever its grants, which
is how `tdx auth logout` ends the token its browser sign-in saved. The
session-only CLI commands stay session-only: a CLI sign-in issues a token,
never a dashboard session.

## 11. Storage and replicas

User management keeps people, roles, invites, keys, workspaces, policy and
budgets in an **access store**, spend in a **spend ledger**, and spend alerts
in an **alert store**, beside the configuration store. The alert store holds
the threshold marks, the alerts, their deliveries and who has read them:

| Backend | Where |
| --- | --- |
| Embedded (no database) | `access.sqlite` in the state directory (`~/.tokedex/access.sqlite`; `/home/node/.tokedex/access.sqlite` in the container), or the file `TOKEDEX_ACCESS_STORE_PATH` names |
| Postgres (`TOKEDEX_DATABASE_URL`) | the `access`, `limits` and `alerts` migration namespaces in `TOKEDEX_DATABASE_SCHEMA`, applied with the other migrations by `tokedex-gateway migrate`; `TOKEDEX_ACCESS_STORE_PATH` is ignored, with a warning |

Sessions and sign-in throttling records live in the same store. Alert
channels are part of the access store, and a `slack` channel's sealed URL is
kept beside them. Either way, spend the ledger could not write yet waits on local
disk, in `TOKEDEX_SPEND_SPILL_DIR`, until it can be written (§7).

Back up `access.sqlite` with the configuration store and the auth directory:
the verifier root checks every key and session, and the pepper every password.

Replicas sharing a database must share:

- `TOKEDEX_FINGERPRINT_KEY`, `TOKEDEX_VERIFIER_ROOT` and the KEK custody
  ([self-host.md](../self-host.md)), as for the configuration store; the
  gateway refuses to boot without them;
- the password pepper (`TOKEDEX_PASSWORD_PEPPER`, or one auth directory every
  replica mounts); once a replica has started setting a password, one whose
  pepper differs from the one the store records refuses to boot (§4.1);
- a positive `TOKEDEX_CONFIG_POLL_INTERVAL_MS` (default `2000`): each replica
  polls the access store at that interval, which bounds how long another
  replica keeps serving a key that was disabled or revoked. The gateway refuses
  to boot with `0` and a database, since a replica would then read the others'
  changes only when it restarts or makes one of its own, and with more than
  `2147483647` (about 24 days), which does not fit a timer.

A change made on any replica is held to the store as it is when it commits,
not only to that replica's copy: a commit lands only on the store revision
its change was planned on, and one that another replica's commit has passed
writes nothing and is planned again over it. So the key caps, the last
Owner, a review's acknowledgement (§6.3), a deprovision's reviewed plan (§9)
and the first account (§3) hold across replicas as they do on one. Before it
authorizes a change sent to the control API, once it knows who is asking, a
replica also reads what the store has gained since its last poll, so the
change is reviewed and checked against what the store holds rather than a
copy up to a poll old. Invites are judged the same way: a replica reads the
store before it shows or accepts an invite whose link matched, and before an
SSO sign-in chooses between a pending invite and JIT (§5.3), so an invite into
a workspace another replica has just made is neither refused as one into an
archived workspace nor passed over for JIT. A change planned on a later
revision than the one its caller was authorized on (another commit landed
while it waited) authorizes its caller again on that revision first, so a
credential or role ended meanwhile, on any replica, writes nothing.

A change planned again waits a short random while first. While other replicas
keep committing first, it keeps trying for five seconds from the first time it
lost, and at least eight times however long the replica's own queue of changes
holds it, then answers 409 `write_conflict`; send it again. A bulk job writing
through one replica can hold back a change made through another for as long as
the job keeps that replica busy, so expect occasional `write_conflict` replies
when scripts write through several replicas at once. The audit journal records
each lost attempt as a failed change with reason `write_conflict`, followed by
the attempt that committed.

Rate limits and the per-address sign-in limits are counted on each replica.
Redis plays no part in user management.

Every replica evaluates budgets and delivers alerts (§7.2), with no leader:

- The marks in the shared alert store make each threshold one alert (for each
  limit it is raised to, §7.2), however many replicas see it cross.
- A delivery is held by one replica at a time, under a lease kept on the
  database's clock, so the replicas' own clocks need not agree.
- `TOKEDEX_SPEND_ALERTS_EVALUATE_INTERVAL_MS` and
  `TOKEDEX_SPEND_ALERTS_DELIVERY_INTERVAL_MS` at `0` keep a replica out of
  either job.
- A replica without the SMTP variables never takes an email delivery, so they
  can go only to the replicas that should send email. Every replica that has
  them should name the same server.
- A `slack` channel's URL, and the Slack app's Client Secret, open only with
  the shared KEK.
- Add to Slack needs the same `https` `TOKEDEX_PUBLIC_URL` on every
  replica: a round trip started on one may be completed on another, which
  refuses it when its public URL is not the one the round trip started with
  (`slack_app_changed`, or `slack_install_unavailable` when it has no `https`
  one).
- A replica whose view of people lags the store by more than twice
  `TOKEDEX_CONFIG_POLL_INTERVAL_MS` holds its emails until it catches up,
  rather than send one to someone who lost access elsewhere.

The embedded store has one writer. When it opens, it hands back any delivery
a previous run left mid-send, so run one gateway per state directory.

## 12. Security notes

- **The password minimum.** The default is 8 characters, the floor NIST SP
  800-63B revision 3 sets for a password a person chooses, with the local
  blocklist and the context checks of §4.1, the pepper, and throttling that
  slows guesses without locking anyone out (§4.2). Revision 4 asks for 15 when a
  password is the only factor, as it is here. An Owner who wants that raises
  `minPasswordLength` (8 to 64) under the sign-in settings; every new password,
  and the dashboard's hints, follow it.

- **The dashboard is an administrative surface.** Sign-in is real, with
  per-person roles, but the console still manages keys, credentials and spend.
  Serve it over HTTPS, set `TOKEDEX_PUBLIC_URL`, and restrict who can reach
  it: a private network, a VPN, or an authenticating proxy. Do not expose it to
  an untrusted network. The `tokedex-gateway` command binds `127.0.0.1` by
  default, and the Compose files publish the container's port on loopback only.
- **Browser protections.** The dashboard and sign-in answer only on the public
  URL's host (or loopback while it is unset). An unsafe request a browser makes
  must come from the gateway's own page: its exact `Origin`, and, with a
  session cookie, the session's `X-TOKEDEX-CSRF` token. The dashboard is served with a strict Content Security Policy (its own
  scripts, styles and API only, no inline script, never framed) and
  `nosniff`, `no-referrer` and `same-origin` opener headers. Every `/auth/v1`
  response is `no-store`.
- **What sign-in discovery tells anyone.** `GET /auth/v1/config` is public: it
  names the sign-in methods, the token prefixes and one bit of install state,
  `firstRun`, which is true until the first account of any kind is made and
  then stays false. It gives no count and nothing about who has an account.
  The bit opens nothing that was not open: the first account is still made by
  the master key's own dashboard session (§3), or by a sign-in through a
  provider configured to make accounts (§5.3).
- **What a refusal tells.** No refusal tells whether an id exists: a record a
  caller may not act on is refused exactly as an id that names nothing. Where
  a route is authorized by the key, budget, invite, person or workspace its
  path or query names, one outside the caller's reach answers 404
  `not_found`, and a caller that holds the route's permission nowhere (an org
  Member with no workspace role asking for a workspace, an admin key never
  granted it) gets 403 `permission_denied`, naming the permission, before
  anything is looked up. A route a person may also use on themselves, such as
  `GET /control/v1/users/:id`, answers anyone else's id 404. A route held at
  install scope (disabling a person, their sessions, a budget adjustment)
  refuses a caller without install-wide authority 403 whatever the id, and an
  invite's target workspace, named in the body, is 404 whether it is unknown
  or out of reach.
- **Who sees secrets.** A key's secret is shown once, in the response that
  mints or rotates it, sent `Cache-Control: no-store`, and never stored.
  A personal key's secret is shown only to its holder. Provider credentials are
  never shown. Captured prompts and responses are readable only with
  install-wide `traces.read`: org Owners and Admins, the master key, and an
  admin key granted it.
- **The master key is for recovery** once an account exists (§3). Keep it out
  of scripts that only need inference or a narrow admin key.
- **Spend alerts show no more than the budgets do.** An alert is shown, and
  emailed to a person, only where its amounts would be (§7.2).
  - The SMTP password stays in the environment: it is never stored, shown or
    logged.
  - A `slack` channel's incoming-webhook URL is sealed with the KEK, as
    provider credentials are, and never shown again, not even in part. So is
    the Client Secret of the Slack app Add to Slack runs through, and the bot
    token Slack returns is never kept.
  - Everyone who collaborates on that Slack app can see, in Slack, the URL
    of every channel added through it.
  - A replica whose key cannot open a channel's URL sends nothing through it.
  - Everyone in a Slack channel reads what it is sent, so the `slack`
    channel's filter, not their roles on the gateway, decides what they see.
    A Slack message carries every name as plain text: it cannot mention
    anyone or make a link.
  - A delivery names an external address only by its digest.
  - An alert carries no prompt or response, no budget note, and no key
    holder's name or address.
  - Delivery logs, delivery records and API replies name a failure by its
    code, never by a URL, an address, or anything a receiver replied.
- **Every change is audited.** Each control-plane change is journaled with the
  person or key that made it; install-wide `audit.read` reads the journal.
  Alert channel changes, test sends and changes to the Slack app are among
  them, naming the fields that changed and never their values.
