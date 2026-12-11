---
title: Single sign-on
description: Connect an OpenID Connect identity provider to the gateway, check it and test sign-in, map groups to roles, then require single sign-on.
---

# Single sign-on

Let people sign in to the dashboard through your OpenID Connect (OIDC) identity provider, with roles from their groups.

Describe the identity provider in a file, such as `oidc.yaml`:

```yaml
providers:
  - id: company
    displayName: Company SSO
    issuer: https://login.example.com
    clientId: <client-id>
    clientSecretEnv: TOKEDEX_OIDC_COMPANY_SECRET
    allowedEmailDomains: [example.com]
    jit: true
    roleMapping:
      orgRoles:
        admin: [tokedex-admins]
        member: [engineering]
```

Keep the file and the client secret in one Secret. Save the client secret in a file named `client-secret`, with no trailing newline:

```bash
kubectl -n tokedex create secret generic tokedex-oidc \
  --from-file=oidc.yaml \
  --from-file=client-secret
```

Merge these into `release-values.yaml`, adding the entries to any `extraEnv`, `extraVolumes` or `extraVolumeMounts` list it already has, and run the `helm upgrade` from [Deploy to production](/gateway/deploy). Every replica restarts with the file mounted. The gateway reads the file only at start-up, and refuses to start on an unknown field or an unset secret. After every change to the file or the secret, run `kubectl -n tokedex rollout restart deployment/tokedex`.

```yaml
extraEnv:
  - name: TOKEDEX_OIDC_PROVIDERS_FILE
    value: /etc/tokedex/oidc/oidc.yaml
  - name: TOKEDEX_OIDC_COMPANY_SECRET
    valueFrom:
      secretKeyRef:
        name: tokedex-oidc
        key: client-secret
extraVolumes:
  - name: oidc
    secret:
      secretName: tokedex-oidc
      items:
        - key: oidc.yaml
          path: oidc.yaml
extraVolumeMounts:
  - name: oidc
    mountPath: /etc/tokedex/oidc
    readOnly: true
```

Open **Members → Sign-in** and choose **Check**. **Identity providers** lists **Company SSO**, and the row reads **ok** once the gateway reaches the identity provider.

You need: a gateway served over [HTTPS](/gateway/https) with its public URL set, an application at your identity provider, and an organisation Owner account with emergency sign-in, for when the identity provider is down. Single sign-on stays off until the public URL is set; the gateway logs a warning at start-up.

## Register an OIDC application

Register an OIDC application at your identity provider with the redirect URI `https://gateway.example.com/auth/v1/oidc/company/callback`. Use the `id` from your provider file in place of `company`, with up to 32 lowercase letters, digits and hyphens. Copy the issuer URL and client ID into the file. Supply the client secret through the Kubernetes Secret above and set `clientSecretEnv` to the name of the environment variable that holds it.

Use the issuer exactly as the provider's tokens carry it.

## Provider file settings

- `allowedEmailDomains` admits only those addresses. List your own domains, so only your organisation's addresses get accounts.
- `jit: true` creates an account at a person's first sign-in. Without it, people need an invitation or a linked account.
- `roleMapping.orgRoles` gives each organisation role to the groups listed, and a person gets the highest one: here `engineering` signs in as a Member and `tokedex-admins` as an Admin.
- `roleMapping.sync: on_login`, the default, refuses the sign-in (`sso_no_role`) of anyone whose groups give no organisation role and no workspace binding, even if you gave them roles by hand. The last active Owner is the exception.
- `clientSecretEnv` names the variable that holds the client secret, which must start with `TOKEDEX_OIDC_`.
- `scim` lets the identity provider create, update and disable people, and push their groups. See [SCIM provisioning](/gateway/scim-provisioning).

Mapping groups to Owner needs `allowSuperRole: true` in `roleMapping`. Leave it off and make Owners by hand, so a change to a group at the identity provider cannot hand out full control. Google's ID tokens carry no groups. With Google, invite people instead of mapping groups.

A sign-in or a confirmation through the identity provider counts as recent from the ID token's `auth_time`, when the person last signed in at the provider, so one login there whose token carries `auth_time` approves at most one staged change. A token without `auth_time` does not count, and a sign-in whose `auth_time` is more than two minutes ahead of the gateway's clock counts as none. Nor does the gateway session's own start count, so signing out of the gateway and in again through a live provider session confirms nothing. **Confirm it's you** asks the provider for a new login (`prompt=login`), and under either `stepUp` setting the gateway refuses an `auth_time` from more than two minutes before the round trip began, or more than two minutes ahead of its own clock. With `stepUp: accept_fresh_login`, a round trip whose token has no `auth_time` also counts, from when it completes, so a provider that ignores `prompt=login` can confirm with a silent redirect, and each such round trip can approve another staged change. The identity provider decides whether a confirmation asks for a password or for multi-factor authentication again. Approving a change that the CLI staged rests on the person reading the change on the **Approve a change** page before they approve it.

Every field and sign-in rule is in the [single sign-on reference](https://github.com/ArtificialAnalysis/tokedex/blob/main/docs/user-management/README.md#5-single-sign-on).

## Connect Microsoft Entra ID

Use your tenant's issuer, `https://login.microsoftonline.com/<tenant-id>/v2.0`. The gateway refuses the multi-tenant ones.

1. In the Microsoft Entra admin centre, register a single-tenant application with a **Web** redirect URI, such as `https://gateway.example.com/auth/v1/oidc/entra/callback` for the provider id `entra`. Its **Overview** shows the **Application (client) ID** and the **Directory (tenant) ID**. Create a client secret for it.
2. In **Token configuration**, add the groups claim with **Group ID** and the optional ID-token claim `email`.
3. Set **Email** for everyone who signs in. The gateway reads the address only from the `email` claim, and Entra ID sends it only for users whose **Email** is set.

```yaml
providers:
  - id: entra
    displayName: Microsoft Entra ID
    issuer: https://login.microsoftonline.com/<tenant-id>/v2.0
    clientId: <application-client-id>
    clientSecretEnv: TOKEDEX_OIDC_ENTRA_SECRET
    scopes: [openid, email, profile]
    emailVerification: provider
    allowedEmailDomains: [example.com]
    jit: true
    roleMapping:
      orgRoles:
        member: [<group-object-id>]
```

- `scopes` leaves out `groups`, which the default scopes include and Entra ID does not define. The claim from step 2 carries the groups.
- Entra ID sends no `email_verified` claim, so `emailVerification: provider` trusts every address in `allowedEmailDomains`, which it requires. Without it, every first sign-in is refused (`sso_email_unverified`).
- `roleMapping.orgRoles` names groups by object id, because the claim carries **Group ID**.

## Connect Okta

Use Okta's `default` custom authorization server, whose issuer is `https://<your-org>.okta.com/oauth2/default`. Okta's org authorization server puts no groups in the ID token.

1. In the Okta Admin Console, create an app integration of the type **OIDC - OpenID Connect**, **Web Application**, with the **Authorization Code** grant and the redirect URI above. Assign the people who should sign in.
2. Under **Security → API → Authorization Servers**, open `default`. On **Claims**, add a claim named `groups`: include it in the **ID Token**, **Always**, with the value type **Groups** and the filter **Matches regex** `.*`.
3. On **Access Policies**, add a policy for the application with a rule that allows the Authorization Code grant. The server has no policy at first, so it refuses every token request.

```yaml
providers:
  - id: okta
    displayName: Okta
    issuer: https://<your-org>.okta.com/oauth2/default
    clientId: <client-id>
    clientSecretEnv: TOKEDEX_OIDC_OKTA_SECRET
    tokenEndpointAuth: client_secret_post
    scopes: [openid, email, profile]
    emailVerification: provider
    allowedEmailDomains: [example.com]
    jit: true
    roleMapping:
      orgRoles:
        member: [engineering]
```

- `tokenEndpointAuth: client_secret_post` sends the client secret in the token request's body.
- `scopes` leaves out `groups`: the `default` server has no `groups` scope and refuses a request for it. The claim from step 2 carries the groups.
- Okta's ID token has no `email_verified` claim, so `emailVerification: provider` trusts every address in `allowedEmailDomains`, which it requires.

## Test sign-in

1. Sign in as an organisation Owner or Admin and open **Members → Sign-in**.
2. Choose **Test sign-in** and sign in as someone who should get access. The result shows the claims the gateway read and the roles it would assign. Nothing is created.
3. Repeat as someone who must be refused.
4. Ask a real user to choose **Continue with Company SSO** on the sign-in page, then check their roles in **Members**.

From a deployment script, check it with the master key or an admin key with the `auditor` preset. The gateway contacts the identity provider; nobody signs in.

```bash
curl -sS -X POST "$TOKEDEX_URL/control/v1/sso-providers/company/check" \
  -H "Authorization: Bearer $TOKEDEX_ADMIN_KEY"
```

```json
{
  "object": "sso_provider",
  "id": "company",
  "displayName": "Company SSO",
  "redirectUri": "https://gateway.example.com/auth/v1/oidc/company/callback",
  "enabled": true,
  "discovery": { "state": "ok", "checkedAt": 1795137738974 }
}
```

`discovery.state` is `failing`, with a `reason`, when the gateway cannot reach the provider.

## Map groups to workspace roles

Select the workspace and open **Settings**. Under **Identity-provider groups**, enter a group, choose its role, then choose **Add group**. Choose **Save groups** to open **Review group changes**. Review the changes and choose **Save groups** in the dialog to apply them.

The gateway applies group changes at a person's next sign-in, or at once for people provisioned with [pushed groups](/gateway/scim-provisioning#push-groups), and never removes the last Owner. To end someone's access at once, open them in **Members** and choose **Disable**; do this as well as removing them at the identity provider, since an open session outlasts a group change.

## Confirm it's you

Some changes, such as saving group bindings or creating an admin key, ask you to confirm it's you if you signed in more than ten minutes ago. Through single sign-on, that counts from when you last signed in at your identity provider, and if the provider doesn't say when, you confirm every time. The gateway sends you to the identity provider to sign in again.

Entra ID asks for your password, but by default not for MFA. Requiring MFA each time needs a Conditional Access policy, which needs Entra ID P1.

## Link an existing account

If you already have an account, sign in with your password before using SSO for the first time. Open **Account → Profile & sign-in** and choose **Connect Company SSO**. Linking removes your password unless your account has emergency sign-in.

With `jit: true`, signing in through SSO before linking can create a separate account if the address on your existing account is unverified, as with a password invitation. If the identity provider verifies an email address that an existing account already holds as verified, the gateway refuses the new sign-in with `sso_account_exists` until you link the identity.

## Require single sign-on

Require it only once **Test sign-in** admits and refuses the right people, and at least one Owner, better two, has emergency sign-in and has signed in with its password. Otherwise only the master key signs in while the identity provider is down, and the gateway warns you of that.

1. Sign in as an organisation Owner and open **Members → Sign-in**.
2. Under **Sign-in settings**, select **Require single sign-on** and choose **Save**.

From then on, a password signs in only an account with emergency sign-in, and the master key still signs in. Open sessions continue: **Sign everyone out** ends them and revokes every personal access token. Choose it when sessions opened with a password must end now, and warn people first, since their tokens stop too.

Next: [People and workspaces](/gateway/people-and-workspaces), [Recover dashboard access](/gateway/recover-access) or [HTTPS and reverse proxies](/gateway/https).
