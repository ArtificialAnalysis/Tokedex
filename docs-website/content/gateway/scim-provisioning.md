---
title: SCIM provisioning
description: Let your identity provider create, update and disable gateway accounts over SCIM 2.0, then rotate or revoke its token.
---

# SCIM provisioning

Let your identity provider create people in the gateway, keep their names and addresses current, and disable them when they leave, over SCIM 2.0. This page gives the steps for Microsoft Entra ID and Okta.

You need: [single sign-on](/gateway/single-sign-on) working for the same identity provider, a gateway served over [HTTPS](/gateway/https) with its public URL set, and an organisation Owner account. SCIM adds and disables people; their roles come from their groups, at sign-in or, if you [push groups](#push-groups), as the groups change.

## Create the SCIM token

Make a random token of 32 bytes:

```bash
openssl rand -base64 32
```

Add it to the `tokedex-oidc` Secret from [Single sign-on](/gateway/single-sign-on) as `scim-token`, and expose it to the gateway as an environment variable whose name starts with `TOKEDEX_OIDC_`:

```yaml
extraEnv:
  - name: TOKEDEX_OIDC_COMPANY_SCIM
    valueFrom:
      secretKeyRef:
        name: tokedex-oidc
        key: scim-token
```

Add a `scim` block to the provider in your provider file:

```yaml
providers:
  - id: company
    # ... the single sign-on settings ...
    scim:
      tokenEnv: TOKEDEX_OIDC_COMPANY_SCIM
      linkClaim: oid
```

- `tokenEnv` names the variable that holds the token. The gateway refuses to start if the token is unset, shorter than 43 characters, equal to the provider's client secret, or the same as another provider's token.
- `linkClaim` is the ID-token claim your identity provider sends as each user's `externalId`. Use `oid` for Microsoft Entra ID; it needs the `profile` scope, which is in the default scopes. Use `sub` for Okta, whose user id is the token's subject.

Restart the gateway with `kubectl -n tokedex rollout restart deployment/tokedex`. The SCIM base URL is `https://gateway.example.com/scim/v2/company`, with the provider's `id` in place of `company`.

## Before you assign anyone

1. Upgrade every replica to a version with SCIM before the identity provider sends to any of them.
2. Check who the provider's pushes can find. With an admin key or session that may read people:

   ```bash
   curl -sS "$TOKEDEX_URL/control/v1/sso-providers/company/scim" \
     -H "Authorization: Bearer $TOKEDEX_ADMIN_KEY"
   ```

   - `unmanaged` lists people who sign in through the provider but are not provisioned by it. Its deactivation does not reach them until a push joins them.
   - `linksWithoutDirectoryId` counts people whose Entra ID link has no object id yet. A push cannot find them: ask them to sign in once before you assign them, or the push makes a second account.
   - `waiting` lists pushed users bound to nobody yet, and `removed` lists deleted ones.

   > **Tip:** With the CLI signed in, `tdx api GET /control/v1/sso-providers/company/scim` reads the same list.
3. Assign people at the identity provider.

## Connect Microsoft Entra ID

The enterprise application of your sign-in app registration cannot provision, so create a second one for provisioning. Sign-in stays on the app registration ([Connect Microsoft Entra ID](/gateway/single-sign-on#connect-microsoft-entra-id)). Give the provider `linkClaim: oid`:

```yaml
providers:
  - id: entra
    # ... the single sign-on settings ...
    scim:
      tokenEnv: TOKEDEX_OIDC_ENTRA_SCIM
      linkClaim: oid
```

1. In the Microsoft Entra admin centre, choose **New application → Create your own application**, then **Integrate any other application you don't find in the gallery**.
2. In the new application, choose **Provisioning** and set **Provisioning Mode** to **Automatic**.
3. Under **Connectivity**, enter the base URL as **Tenant URL**, such as `https://gateway.example.com/scim/v2/entra`, and the token as **Secret Token**, then choose **Test Connection**.
4. Under **Mappings**, open the user mapping and map the source attribute `objectId` to `externalId`, in place of the default mapping. Keep `userPrincipalName` mapped to `userName` as the matching attribute. Set this before the first push: the gateway refuses every later change of a user's `externalId` (400 `mutability`).
5. Assign the people who should get access, then set **Provisioning Status** to **On**.

Entra ID sends updates within its provisioning cycle, usually 40 minutes. **Provision on demand** pushes one person or group at once. Do not rely on it for a change to a group's members or for a deleted user: those wait for the cycle. If `externalId` carries anything other than the object id, the gateway cannot join a pushed user to their sign-in, and refuses that sign-in (`sso_account_exists`) rather than give them a second account.

## Connect Okta

Okta's OIDC application has no SCIM option, so provision through a second application of the type **SWA**. Sign-in stays on the OIDC application ([Connect Okta](/gateway/single-sign-on#connect-okta)). Okta's user id is the same in both and matches the ID token's `sub`.

1. In the Okta Admin Console, create an app integration of the type **SWA**, and hide it from users. Under **General → App Settings**, set **Provisioning** to **SCIM**.
2. On **Provisioning → Integration**, enter the base URL as **SCIM connector base URL** and `userName` as **Unique identifier field for users**. Select **Push New Users** and **Push Profile Updates**, set **Authentication Mode** to **HTTP Header**, and enter the token. Choose **Test Connector Configuration**.
3. On **Provisioning → To App**, enable **Create Users**, **Update User Attributes** and **Deactivate Users**.
4. In the **Profile Editor**, add an attribute to the application's user profile with the variable name `oktaExternalId`, the external name `externalId` and the external namespace `urn:ietf:params:scim:schemas:core:2.0:User`. Okta reserves `externalId` as a variable name. The external name copies the variable name as you type, so set it back to `externalId`.
5. Under **Mappings**, map `user.getInternalProperty("id")` to `oktaExternalId`, applied on create and update.
6. Assign the people who should get access.

The gateway's sign-in and SCIM have been run against live Okta and Entra ID tenants. With Entra ID, group overage and Conditional Access policies have not been tried. Google Workspace is not supported.

## Push groups

Pushed groups set a provisioned person's organisation roles, through `roleMapping.orgRoles`, and their workspace roles, through each workspace's group bindings, as soon as the groups change. They can also give each member a default budget. Without them, roles change only when the person next signs in.

Add `groups` to the provider's `scim` block. `key` names the attribute of a pushed group that your bindings and `roleMapping.orgRoles` name groups by: `externalId` for Entra ID, or `displayName` for Okta, which sends no `externalId` for a group.

```yaml
    scim:
      tokenEnv: TOKEDEX_OIDC_COMPANY_SCIM
      linkClaim: oid
      groups:
        key: externalId
```

Pushed groups need `roleMapping.sync: on_login`: the gateway refuses to start with `initial`. From then on, a provisioned person's roles come only from pushed groups, so map `roleMapping.orgRoles` to groups you push. Okta cannot push its built-in **Everyone** group: an organisation role mapped to it stops applying to provisioned people.

1. Upgrade every gateway replica, add `groups` and restart. Push the groups straight away: from the restart on, a provisioned person's sign-in uses the pushed groups, not the ones in their token, so someone who signs in before their groups arrive is refused (`sso_no_role`) until they do.
2. Push the groups:
   - **Entra ID:** under **Mappings**, enable **Provision Microsoft Entra ID Groups**, keep `objectId` mapped to `externalId`, and assign the groups to the application. Your bindings already name the groups' object ids. Assigning groups needs Entra ID P1. On Entra ID Free, set **Scope** to **Sync all users and groups** instead. That pushes every user and group in the tenant, guests included: the gateway refuses (400) each guest whose address `allowedEmailDomains` does not admit, again at every cycle.
   - **Okta:** on the SCIM application's **Provisioning → Integration**, select **Push Groups**. Then on the **Push Groups** tab, find each group your bindings name and create it in the gateway. Your bindings name groups by name.
3. Open each workspace's **Settings**. A binding whose group the provider has not pushed is marked, and gives nobody anything. Fix the binding or push the group.

Each group's first push sets the roles and budgets of everyone in it. So does every change to a workspace's bindings, from **Settings** or a policy file.

A group change at the identity provider reaches sign-in only when it is pushed. With Entra ID, a provisioned person you add to a group gets its roles at the next provisioning cycle, up to about 40 minutes later. If no other group gives them a role, they cannot sign in until then.

With `key: externalId`, renaming a group at the provider changes nothing. With `displayName`, a rename takes away every role and default budget the group gave, until you change the bindings and `roleMapping.orgRoles` to the new name. The gateway logs a warning that names the group, and the workspace's **Settings** marks the binding. A group holds at most 5,000 members; a push that would make it larger is refused and changes nothing.

### Group default budgets

A binding can give each member of its group a default budget in that workspace. Set `budget` on the binding in the policy file: choose **All workspaces**, open **Settings**, and under **Policy as a file** download the policy as YAML, edit it, plan it and apply it. The workspace's **Identity-provider groups** card then shows each binding's budget.

```yaml
workspaces:
  - id: <workspace-id>
    # ... the workspace's other settings ...
    idpBindings:
      - providerId: company
        group: <group object id>
        role: developer
        budget: { window: month, limit: "50.00" }
```

- The budget is for each person in each workspace, not an organisation-wide total: someone whose groups bring them into two workspaces gets a budget in each.
- The window is a day, a week or a month. A lifetime budget is refused.
- Someone in several bound groups gets the most generous budget for each window; a bound group without a budget adds none. Budgets in different windows all apply.
- The gateway raises, lowers and removes these budgets as people join and leave groups and as bindings change.
- A budget an administrator sets on the person in that workspace, or a group default they change, wins. The gateway never changes or removes it, even when the person leaves every group.
- A deleted group default comes back at once while the person's groups still give it. To lift it, set the person's own budget.

## What the gateway does with each push

- **A new user** becomes a person with an unverified address, which `allowedEmailDomains` must admit. Their first sign-in links them by `linkClaim`, not by address, under the provider's usual domain rules. With `roleMapping.sync: initial`, that first sign-in gives them their mapped roles.
- **An existing account** is joined only when its owner has already signed in through this identity provider with the same `externalId`. Otherwise a user whose address an existing account holds waits, and is joined at that person's next sign-in through the identity provider.
- **Name and address** follow the identity provider. Nobody can change them in the gateway.
- **Deactivation** disables the person at once: their sessions end, and their own keys and access tokens stop. Workspace keys keep working. Disabling the last active Owner is refused.
- **Deletion** disables the person and blocks the identity from being provisioned again, or from signing in, until you [clear it](#provision-someone-again), even if you enable the person. Nobody is offboarded: offboard them from **Members** to review their keys.
- **A waiting user** that is deactivated or deleted changes nobody's access until that person's next sign-in through the identity provider, which it refuses. Until then their sessions and keys keep working: check `waiting` in the inventory, and disable the person in **Members** if they must stop now.

An identity provisioned for one person never signs in to, or links to, another account: that sign-in is refused with `sso_account_exists`. A provisioned person cannot have emergency sign-in, so give it to an Owner the identity provider does not provision. Every change appears in the audit log with the identity provider as the actor.

| At the identity provider | In the gateway |
| --- | --- |
| Entra ID: unassign or soft-delete | Disabled. Entra ID sends no later delete for someone it unassigned. |
| Entra ID: hard delete | Disabled, and the identity is blocked until you clear it. |
| Entra ID: reactivate | Enabled, unless you hold them disabled. |
| Okta: unassign or deactivate | Disabled. |
| Okta: assign again | Enabled, unless you hold them disabled. |
| Okta: suspend | Nothing: Okta stops their Okta sign-in but sends no change, so their keys keep working. Disable them in **Members** if they must stop. |
| Okta: delete | Nothing more: Okta never deletes a user. They stay disabled from the deactivation Okta requires first, and the pushed groups still list them. Offboard them in **Members**. |
| Okta: unlink a pushed group and delete it in the app | The group is deleted, and the roles and default budget it gave end at once. Bindings that name it stay, and match nothing. |
| Either: remove someone from a pushed group | The roles and default budget that group gave them end at once. The last active Owner keeps the Owner role, and can still sign in. |

## Resolve a sign-in refused as `sso_account_exists`

A push can make a second account for someone whose existing account the gateway could not match, for example an Entra ID link with no object id yet. Their own sign-in is then refused. The identity provider's changes to that user's active state, and deletions of that user, are refused too (409), so they fail at the identity provider, rather than disable the second account while the person keeps using their own. The provider's card in **Members** counts the conflicts, and the inventory lists them under `conflicts`. Until you join them, disable the person in **Members** if they must stop now. To join them:

1. Open the second account in **Members** and offboard it.
2. On its **Profile** tab, choose **Allow provisioning again**.
3. Ask the person to sign in. Their link records the object id, and the identity provider's next push joins their existing account.

The same refusal follows when the identity provider deletes someone who never signed in and creates them again under a new id: the old, disabled account still holds their address. Offboard the old account, then ask them to sign in.

## Hold someone disabled

Open them in **Members**, open **Danger zone** and choose **Disable**, or **Hold disabled** if the identity provider has already deactivated them. They stay disabled, whatever the identity provider sends, until you choose **Release hold**. They are then active again only while the identity provider says they are.

## Provision someone again

After the identity provider deletes someone, or after you offboard them, it cannot provision that identity again until you clear it. Open them in **Members** and, on the **Profile** tab, choose **Allow provisioning again**. It asks you to confirm your sign-in, and API keys cannot do it. A hold you set is kept.

- **They had signed in through the identity provider:** the next push joins them again. If you offboarded them, their identity is retired: the next push makes a new account, but that identity cannot sign in to it.
- **They never signed in:** offboard them first, then allow provisioning again, and the next push makes a new account. Without the offboard, the old account still holds their address, so the push waits and their sign-in is refused.

A deleted user that was never joined to anyone has no person to open. It is listed on the provider's card in **Members** → **Sign-in**, with its own **Allow provisioning again**.

## Rotate the token

1. Make a new token and add it to the Secret as `scim-token-next`. Expose it as `TOKEDEX_OIDC_COMPANY_SCIM_NEXT`, set `nextTokenEnv: TOKEDEX_OIDC_COMPANY_SCIM_NEXT` in the `scim` block, and restart the gateway. It now accepts both tokens.
2. Enter the new token at the identity provider.
3. Store the new token as `scim-token`, remove `nextTokenEnv` and `scim-token-next`, and restart the gateway.
4. Test the connection at the identity provider. In Okta, choose **Test Connector Configuration**; it now passes only with the new token. Okta does not retry a push refused during the rotation: retry it from Okta's **Tasks**.

## Revoke the token

If the token leaks, remove the provider's `scim` block and restart the gateway. The identity provider's pushes are then refused. Accounts, sign-in and people's status are unchanged. Make a new token and connect again when you are ready.

A leaked token can create people, and rename or disable anyone who signs in through its own identity provider. By deleting or misdirecting someone's identity, it can stop them signing in through the identity provider until you clear or reconcile it. It cannot disable people with emergency sign-in, who keep their password, or the last active Owner, who can still sign in. It cannot read or change keys, workspaces or other providers' people. Without pushed groups it cannot change roles. With [pushed groups](#push-groups), it can change the roles and default budgets that your bindings and `roleMapping.orgRoles` give provisioned people, so review their roles after you revoke it.

Next: [Single sign-on](/gateway/single-sign-on), [People and workspaces](/gateway/people-and-workspaces) or [Recover dashboard access](/gateway/recover-access).
