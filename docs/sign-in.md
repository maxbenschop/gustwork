# Sign-in

Gustwork never stores passwords (docs/decisions.md #2). People sign in with
single sign-on (OIDC or SAML), a passkey, their linked GitHub account, or a
link sent to their work email.

## First run

On first boot the web server logs:

```
Gustwork is not set up. Open https://gustwork.acme.internal/setup and enter setup code 4821-7730. It expires in 24 hours.
```

Until setup finishes, every page goes to `/setup`, which asks for that code,
then the owner's name and work email, then the organization name and the URL
people use to reach Gustwork. Nothing is saved until **Finish setup**, which
checks the code again. Only the server log has the code, so whoever reaches
the URL first can't claim the install. Restarting the web server prints a new
code. Wrong codes are limited to 10 a minute per client address, so someone
else guessing doesn't keep you out, and to 100 a minute in total. Client
addresses are known behind a proxy named in `GUSTWORK_TRUSTED_PROXIES`
([security.md](security.md#recommended-deployment)); without it everyone
shares the 10.

Setup doesn't take an `https` address while you have it open over plain
`http` ([The Gustwork URL](#the-gustwork-url) says why). Open the `https` address
and finish there, or save the `http` one for now.

**Automated installs:** set `GUSTWORK_OWNER_EMAIL` (and optionally
`GUSTWORK_OWNER_NAME`, `GUSTWORK_ORG_NAME`, `GUSTWORK_URL`). Gustwork then sets itself
up on boot and logs a sign-in link for the owner instead of a setup code.

Installs from before sign-in existed go through setup once; it takes over the
placeholder owner and keeps all data.

## The Gustwork URL

The address people open Gustwork at. Links in emails, Slack and pull requests use
it, and so do the redirect URLs of single sign-on, passkeys, and session
cookies: once it starts with `https://`, browsers keep someone signed in only
over `https`. The one saved in the app (at setup, then **Admin → Security,
Gustwork URL**) counts; `GUSTWORK_URL` is used only while none is saved.

Because of the cookies, saving an `https` address before `https` works would lock
everyone out, the owner with a link from the server included. So Gustwork
refuses it from a page that is open over `http`: open the `https` address in your
browser, sign in there and save it there. (`http://localhost` is the exception:
browsers other than Safari keep the sign-in there, and a tunnel's address is
saved from it.)

**When the saved address doesn't work,** change it on the server, where nobody
needs to sign in:

```bash
pnpm gustwork url                                 # shows the address in use
pnpm gustwork url https://gustwork.example.com    # saves another one
```

In Docker: `docker compose exec worker gustwork url …`; on Kubernetes, `kubectl
exec` into the worker. With the installer, `gustwork install --domain <name>`
does it along with the rest. It applies at once and is in the audit log with the
server account that ran it.

After moving to another host name, also change the redirect URL at your identity
provider and the webhook and callback URLs of your GitHub App. Passkeys belong to
the old name, so people sign in another way and add a new one.

## Email

Sign-in links, invitations and notifications go out through one mail server.
The owner sets it up on **Admin → Security → Email**, without touching the
server:

1. **Set up email**: the server (`smtp.example.com`), the security
   (STARTTLS, usually port 587; TLS, usually port 465; or none, for a relay on
   a trusted network), the port (empty for the usual one), the user name and
   password, and the From address (`Gustwork <gustwork@acme.com>`). Or paste
   one SMTP URL, `smtps://user:password@smtp.example.com:465`, under
   **Or paste an SMTP URL**. `smtp://` means STARTTLS; add `?ignoreTLS=true`
   for no encryption, or `?secure=true` for TLS.
2. **Send test email**: one message to you. When it fails, the page shows the
   mail server's answer (a wrong password reads like
   `535 5.7.8 Authentication failed`).

The password is encrypted like model provider keys and is never shown again;
leave the field empty when editing to keep it (unless you change the user
name: a new user name needs its password). Where the install allows secret
references, `vault://…`, `aws-sm://…` or `gcp-sm://…` work in its place. The
web app and the worker read the settings on every send, so a change applies at
once, without a restart. Saving, removing and test emails are in the audit log
(**Email set up**, **Email settings changed**, **Email settings removed**,
**Test email sent**), with the password only as "Set" or "Set (changed)". When
notifications can't be emailed, the section and a banner for admins show the
server's last answer.

On hosted Gustwork the mail server must be a public address.

### From the server's environment

`GUSTWORK_SMTP_URL` (e.g. `smtps://user:pass@smtp.example.com:465`) and
`GUSTWORK_EMAIL_FROM` still work, and win when set: the Email section then
shows the server and sender read-only, marked **Set by the server's
environment**, and **Send test email** still works. Use them for installs
managed from `.env` or Helm values. To move to the form, remove both and
restart Gustwork.

## Email links

With email set up, people enter their work email and get a link plus a
6-digit code; both work once and expire in 15 minutes. The link opens a page
with a **Sign in** button rather than signing in on open, so mail scanners
don't use it up. The page says the same thing, just as fast, whether or not the
address belongs to someone. So it can't say that an email failed to go out: that
is in the web server's log, and **Send test email** shows the mail server's answer.

Guessing the code: each code takes at most five tries, counted in the same
statement that checks the limit, so parallel guesses can't get past it. A
person can be sent one link a minute and ten an hour, and a new link expires
the old one without resetting its count. That is at most 50 guesses an hour
against a million codes. A client address gets 10 wrong codes a minute,
whoever they are for, and all addresses together 100.

Keeping someone out: anyone can type wrong codes for an address, so wrong
codes only ever stop the code. The link in the email keeps working. One client
address can ask for five of a person's ten links an hour, so one stranger
can't use up all of them. The code form gives one answer for a wrong code, an
expired one and an address nobody has, so it doesn't show who is a member
either; the audit log has the real reason.

Without email, links are printed to the web server log in development. In
production, people use SSO, a passkey or a link from the command below.

## Passkeys

The sign-in for installs without an identity provider (decision 2). A passkey
is a key pair the person's device (or password manager, phone or security key)
makes for this Gustwork; Gustwork stores only the public key and checks a
signature over a fresh challenge at each sign-in. It can't be phished or
reused on another site, and nobody needs SMTP or the owner to sign in again
when a session ends.

- **When.** Right after **Finish setup**, the owner is asked to **Add a
  passkey** (or **Skip for now**). Invited members are asked the same after
  **Accept invitation**. Anyone can add more, rename or remove them under
  **Your account, Passkeys** (at most 10 each).
- **Signing in.** The sign-in page shows **Sign in with a passkey** once
  anyone in the organization has one. One tap: the browser offers the
  passkeys it has for this site and the person confirms with a fingerprint,
  face or device PIN. No email to type.
- **Where they work.** Passkeys belong to the host of the Gustwork URL
  (Settings, Organization), so they need that URL on `https` (or
  `http://localhost` in development). Changing the URL's host makes every
  passkey stop working; people add new ones after signing in another way.
  On plain `http` the passkey prompt and section are hidden.
- **Checks.** Passkeys are discoverable and need user verification. The
  challenge is single use (an httpOnly cookie, 5 minutes) and bound to its
  purpose; registering is bound to the session that asked. The origin, the
  relying party, the signature and the signature counter are verified
  (`@simplewebauthn/server`); a counter that goes backwards means a copied key
  and is refused. Removed people's passkeys stop working at once.
- **Lost passkey.** Sign in with an email link (when SMTP is set up) or a link
  from the owner (`gustwork auth link`, [Break-glass](#break-glass)), then add
  a new passkey. Removing a passkey doesn't end sessions it started: use **Sign
  out of other sessions**.

## Sign in with GitHub

On self-hosted installs whose GitHub App can authorize users. A signed-in
member links their GitHub account once, under **Your account, GitHub, Link
GitHub**; after that the sign-in page offers **Sign in with GitHub**.

- **Matched by id.** Gustwork stores GitHub's numeric user id, proved through
  the App's user authorization, never the login: a login can be renamed and
  then taken by someone else. The login is recorded too, for CODEOWNERS
  routing. One GitHub account links to one active member.
- **Never creates accounts.** An unlinked GitHub account is refused ("No one
  in Acme has linked the GitHub account @login...") and the attempt is in the
  audit log. Invitations still decide who gets in.
- **No token kept.** The user token GitHub issues is used once to read the
  account and then revoked.
- **Setup.** The App needs a client secret and the callback URL
  `<Gustwork URL>/auth/github/callback`. Apps created from the setup checklist
  after this release have both. For an older App, add the callback URL on
  GitHub (the App's settings, **Callback URL**). For an App configured in
  `.env`, also set `GITHUB_APP_CLIENT_ID` and `GITHUB_APP_CLIENT_SECRET`.
  Hosted Gustwork doesn't offer it yet.
- The button shows only when someone has linked GitHub.
- **Also for work started from GitHub.** A workspace can require a linked
  account before a label or a `/gustwork` comment on a GitHub issue starts
  work ([issue-trackers.md](issue-trackers.md#requiring-a-linked-gustwork-account)).
  The link is what proves whose label or comment it was.

**With "Require SSO".** When any verified domain requires SSO, passkeys and
GitHub are hidden for everyone, including people outside that domain: the
sign-in page doesn't offer them, Your account doesn't offer adding a passkey,
and new members aren't asked to add a passkey. Your account still offers
**Link GitHub**, because a link also says whose labels and comments on GitHub
are theirs; signing in with it stays refused. Sessions
that started with either end when "Require SSO" is turned on, as for email
links.
Owners keep the break-glass paths below.

## Single sign-on (OIDC)

**Settings, Security, Set up OIDC.** Register Gustwork at your identity provider
as a web application with the redirect URI shown (`<Gustwork URL>/auth/oidc/callback`),
then enter the issuer URL, client ID and client secret (encrypted at rest with
`GUSTWORK_SECRET_KEY`, which also protects the short-lived sign-in state cookie).

| Provider | Issuer URL |
| --- | --- |
| Google Workspace | `https://accounts.google.com` |
| Okta | `https://<org>.okta.com` |
| Entra ID | `https://login.microsoftonline.com/<tenant-id>/v2.0` |
| Keycloak | `https://<host>/realms/<realm>` |

**Entra ID:** in the app registration, under Token configuration, add the
optional ID token claims `email` and `xms_edov`. Entra never sends
`email_verified`; `xms_edov` is how it says the email's domain is verified.
Without both, Gustwork can't match members to their accounts.

A new provider is off until **Test sign-in** passes; then **Enable** puts
"Continue with <name>" on the sign-in page. The test passes only when the
provider sends an email address it vouches for (`email_verified`, or
`xms_edov` from Entra), because that is how members' first sign-ins are
matched to their accounts. Sign-in uses the authorization
code flow with PKCE, state and nonce.

Accounts are matched on the provider's subject ID, never on email alone. On
someone's first SSO sign-in, Gustwork links the account that has the same
email, but only if the provider says that email is verified. People who
aren't in the organization yet are told so and who to ask; there is no
automatic sign-up.

## Single sign-on (SAML)

**Settings, Security, Set up SAML.** The dialog shows the two URLs your
identity provider asks for before it gives you anything back:

| Gustwork field | What the IdP calls it |
| --- | --- |
| ACS URL `<Gustwork URL>/auth/saml/<id>/acs` | Single sign-on URL, Reply URL, ACS URL, Recipient |
| Entity ID `<Gustwork URL>/auth/saml/<id>/metadata` | Audience URI, Identifier, SP Entity ID |

The entity ID is also Gustwork's metadata, so IdPs that import SP metadata can
read it from there. Then give Gustwork the IdP's side: its **metadata URL** (best:
**Refresh metadata** picks up a new signing certificate), the metadata XML, or
the entity ID, SSO URL and certificate by hand.

- **Signed assertions only.** A response whose assertion isn't signed by a
  certificate from the IdP's metadata is refused, even if the envelope is
  signed. So is one from another issuer, for another audience, older than 10
  minutes, or used before (each assertion signs in once).
- **SP-initiated** ("Continue with Okta" on the sign-in page) always works.
  **IdP-initiated** (the app tile in the IdP's dashboard) is off until you tick
  "Allow sign-in started from the IdP's dashboard"; a RelayState that names a
  page in Gustwork opens it after sign-in.
- **Attributes.** The email comes from the attribute you name, or else from
  `email`, `mail`, Entra ID's `emailaddress` claim, or an email-shaped NameID.
  The name comes from `name`, `displayName`, or first and last name. Groups come
  from the attribute you name (default `groups`) for group mappings.
- **Matching** works as for OIDC: by NameID once linked, and by email on the
  first sign-in. Unlike OIDC there is no "email verified" flag in SAML, so the
  email is trusted because the assertion is signed by the IdP you set up. Give
  the IdP's admins no way to set their own email attribute.
- Like OIDC providers, a SAML provider stays off until **Test sign-in** passes.

The ACS receives a cross-site POST from the IdP, so the short-lived sign-in
cookie (`gustwork_saml`) is `SameSite=None; Secure`. Serve Gustwork over HTTPS.

### SAML: Okta

1. **Applications** > **Create App Integration** > **SAML 2.0**.
2. **Single sign-on URL**: the ACS URL (leave "Use this for Recipient URL and
   Destination URL" ticked). **Audience URI (SP Entity ID)**: the entity ID.
   **Name ID format**: EmailAddress. **Application username**: Email.
3. **Attribute Statements**: `email` → `user.email`, `name` →
   `user.displayName`. For group mappings, a **Group Attribute Statement**
   `groups` with a filter such as *Starts with* `gustwork-`.
4. Finish, then on the **Sign On** tab copy the **Metadata URL** into Gustwork.
5. Assign people or groups, then **Test sign-in** in Gustwork and **Enable**.

### SAML: Entra ID (Azure AD)

1. **Enterprise applications** > **New application** > **Create your own
   application** > *Integrate any other application you don't find in the
   gallery*.
2. **Single sign-on** > **SAML**. **Basic SAML Configuration**: Identifier
   (Entity ID) = the entity ID, Reply URL = the ACS URL.
3. **Attributes & Claims**: keep the email claim; set **Unique User
   Identifier** to `user.mail` (or `user.userprincipalname` if that is the
   address) with format *Email address*. For group mappings, **Add a group
   claim** > *Groups assigned to the application*, *Group ID*, and enter
   `http://schemas.microsoft.com/ws/2008/06/identity/claims/groups` as Gustwork's
   groups attribute.
4. **SAML Certificates**: copy the **App Federation Metadata Url** into Gustwork.
   Entra ID signs the assertion by default ("Sign SAML assertion"); keep it.
5. **Users and groups**: assign who may sign in.

Group overage (more than 150 groups in a SAML token) works as for OIDC: Entra
ID sends a link instead of groups, and Gustwork removes mapped access.

### SAML: Google Workspace

1. Admin console > **Apps** > **Web and mobile apps** > **Add app** > **Add
   custom SAML app**.
2. On **Google Identity Provider details**, download the metadata (Option 2).
   Google has no metadata URL; paste the XML into Gustwork.
3. **Service provider details**: ACS URL and Entity ID from Gustwork. Leave
   **Signed response** unticked: Google then signs the assertion, which
   Gustwork requires. **Name ID format** EMAIL, **Name ID** *Basic Information >
   Primary email*.
4. **Attribute mapping**: *Primary email* → `email`, *First name* →
   `firstName`, *Last name* → `lastName`. For group mappings, **Group
   membership** → `groups` with the groups you'll map (they arrive by name), or
   use the Directory API as for OIDC (above).
5. **User access**: turn the app on for the organizational units that use
   Gustwork. It can take a few minutes to apply.

### SAML: OneLogin

1. **Applications** > **Add App** > *SAML Custom Connector (Advanced)*. Use
   *SCIM Provisioner with SAML (SCIM v2 Enterprise)* instead if you will also
   provision with SCIM.
2. **Configuration**: Audience (EntityID) = the entity ID; Recipient, ACS
   (Consumer) URL = the ACS URL; ACS (Consumer) URL Validator = the ACS URL
   with `.` escaped. **SAML signature element**: *Assertion* or *Both*.
   **SAML nameID format**: Email.
3. **Parameters**: add `email` (Email) and `name` (Name), each with "Include in
   SAML assertion"; for group mappings `groups` (*User Roles* or *MemberOf*,
   semicolon-delimited input, multi-value output).
4. **SSO** tab: copy the **Issuer URL** (it serves the metadata) into Gustwork.

### SAML: JumpCloud

1. **SSO Applications** > **Add New Application** > **Custom Application** >
   *Manage Single Sign-On (SSO)*, *Configure SSO with SAML*.
2. **SP Entity ID**: the entity ID. **ACS URL**: the ACS URL. **SAMLSubject
   NameID**: email. **Sign**: *Assertion*.
3. **Attributes**: `email` → email, `name` → displayname. For group mappings,
   tick **include group attribute** and name it `groups`.
4. Save, then **Export Metadata** and paste the XML into Gustwork.
5. **User Groups**: bind the groups that may sign in.

## Groups: teams, roles and unit admins from your identity provider

Teams, roles and business unit admins can follow the groups of an OIDC provider (Okta, Entra ID or
Google Workspace), so team membership is kept in one place. Groups are read at
every SSO sign-in, after the person has matched an active member and before
their session starts; if reading or applying them fails, the sign-in stops
with a message rather than going ahead with stale access. The decisions are
pure functions in `packages/core/src/identity.ts` (`planGroupSync`); the
database side is `apps/web/lib/identity.ts` (`syncSignIn`), called from the
OIDC callback.

Admin > People > Sign-in > a provider. Only the owner can change this
("Manage sign-in"). Admins can see it.

- **Group → team.** Everyone in the group joins the team, optionally as lead.
  Several groups can map to the same team.
- **Group → role.** The first matching rule in the list sets the person's role.
  **Owner can never come from a group.** Make owners by hand. Owners' roles are
  never changed by a mapping.
- **Mapped teams follow the provider.** A team with at least one mapping is
  marked "Managed by Okta". Nobody can be added to it or made lead by hand, and
  members the provider added can't be removed by hand. People who aren't in a
  mapped group leave at their next sign-in, even if they were added by hand
  before. Until then, members added by hand can still be removed on the team's
  page, so someone who never signs in with the provider doesn't keep the team.
  Teams without a mapping stay manual. Invitations, the invite link and join
  requests can't put anyone in a mapped team either: an invitation sent before
  the team was mapped skips it when it is accepted.
- **One provider per team.** A team can follow the groups of one identity
  provider. Mapping it from a second provider is refused, because each would
  remove the members the other one adds.
- **Group → business unit admin** (gustwork#219). Everyone in the group becomes
  an admin of the unit (docs/business-units.md). Several groups can map to the
  same unit. A unit with a mapping is marked "Managed by Okta" on its Admins
  tab and follows the provider like a mapped team: nobody can be made an admin
  there by hand, flags the provider set can't be removed by hand, and people
  who aren't in a mapped group lose the flag at their next sign-in. Until then
  a flag set by hand can still be removed. One provider per unit, as for teams.
  Units without a mapping stay manual.
- **Mapped roles follow the provider.** A role set by a group shows "managed by
  Okta" and can't be changed in People. When the person leaves every role group,
  they go back to their domain's fallback role. A role set by hand is left alone
  while no role group matches.
- **Applied at every SSO sign-in.** Someone removed from a group loses the team
  at their next sign-in with the provider, or at once when groups come from
  SCIM provisioning (below). Email links and codes can't ask the provider, so
  they leave teams and roles as the last SSO sign-in set them; "Require SSO"
  (below) stops people at your domain from using them. Losing the team removes
  everything the team gives them: its workspaces, the models, environments
  and tools its access allows (docs/access-and-budgets.md), and leading it.
- **Applied when you save.** Adding or removing a mapping applies it right away
  to everyone whose groups Gustwork knows from their last sign-in.
- **Fails closed.** If groups can't be read at sign-in (Entra ID group overage,
  a Google Directory API error), the person is treated as in no groups: mapped
  teams, mapped roles and mapped business unit admin flags are removed, and the
  reason is recorded.
- **Fallback role per domain.** When the role group someone was in no longer
  matches, they go back to the role set for their email domain (for example
  `contractors.acme.com` → Viewer). Unlisted domains fall back to Member.
  Sign-in never creates accounts (see above), so this is not a starting role
  for new people: they get the role their invitation gave them.

### Preview

Adding or removing a mapping shows its effect first: "14 people would join
Payments: Ana, Sam, ..." with who would leave and whose role would change, and
"2 people would become admins of Fintech" for a unit. It's based on the groups
each person had at their last sign-in with that provider. It also lists people
already in a mapped team, or admins of a mapped unit, whose groups aren't known
yet (they haven't signed in with the provider): they lose the team or the flag
at their first sign-in with it unless they're in a mapped group, and you can
remove them by hand now.

### Audit

Every change goes to the audit log (docs/audit-log.md): who added or removed a
mapping, a domain's fallback role or changed how a provider reports groups
(category Sign-in), and every team join, leave, role change and business unit
admin flag added or removed that a sign-in, SCIM or a saved mapping caused
(category People; source SSO when a sign-in caused it, SCIM when SCIM did). A
unit's admins read the events about their unit's admin flags.
The provider page lists the latest.

### Okta

1. In Okta, open the Gustwork app integration > **Sign On** > **OpenID Connect ID
   Token** and set **Groups claim type** to *Filter*, name `groups`, and a
   filter that matches the groups you'll map (for example *Starts with*
   `gustwork-`). Without a filter, Okta sends no groups.
2. In Gustwork, add the provider under Admin > Security (above), then under
   Admin > People > Sign-in > the provider, set **Groups come from** to Okta.
3. Map groups by **name**, exactly as Okta sends them. Matching ignores case.

Okta leaves the claim out when no groups match the filter; Gustwork reads that as
"in no groups".

### Entra ID (Azure AD)

1. In the app registration > **Token configuration** > **Add groups claim**,
   choose **Groups assigned to the application** and emit **Group ID** in the ID
   token.
2. In **Enterprise applications** > Gustwork > **Users and groups**, assign the
   groups you'll map.
3. In Gustwork, add the provider under Admin > Security, then set **Groups come
   from** to Entra ID on its Sign-in page.
4. Map groups by **object id** (a GUID). Entra ID doesn't send names.

If someone is in more than 200 groups and the claim isn't limited to groups
assigned to the app, Entra ID sends an "overage" marker instead of groups.
Gustwork can't tell which groups they're in then, so it removes their mapped
access and records why. Step 1 avoids this.

### Google Workspace

Google's sign-in never includes groups, so Gustwork asks the Admin SDK Directory
API at each sign-in. Not on hosted Gustwork: the Directory API key is one per
install, so it would reach every customer's directory.

1. In Google Cloud, create a service account and a JSON key. Enable the Admin
   SDK API.
2. In the Workspace Admin console > **Security** > **API controls** >
   **Domain-wide delegation**, add the service account's client id with the
   scope `https://www.googleapis.com/auth/admin.directory.group.readonly`.
3. Give Gustwork the key: `GOOGLE_DIRECTORY_CREDENTIALS_PATH=/path/to/key.json`,
   or the JSON itself in `GOOGLE_DIRECTORY_CREDENTIALS`.
4. In Gustwork, add the provider under Admin > Security (issuer
   `https://accounts.google.com`), then on its Sign-in page set **Groups come
   from** to Google Workspace and enter the email of a Workspace admin for the
   service account to act as.
5. Map groups by **group email** (`eng-payments@acme.com`).

Nested groups count: someone in `eng-payments@` who is in `eng@` only because
`eng-payments@` is a member of `eng@` matches a rule on `eng@`, as with Entra
ID. Gustwork makes one Directory API call per group to walk the tree, and a
person in more than 500 groups (nested ones included) fails closed.

If the Directory API call fails, the sign-in fails closed as described above.

## Verified domains and "Require SSO"

**Settings, Security, Verified domains, Add domain.** Gustwork shows a TXT
record to publish:

```
_gustwork-challenge.acme.com  TXT  "gustwork-verification=<token>"
```

**Check DNS** looks it up now. A domain covers its subdomains
(`eng.acme.com`), can be verified by one organization only, and can't be a
shared mail provider (`gmail.com`, `outlook.com`...). Removing the domain
drops "Require SSO" for it; verifying again needs a new record.

Once a domain is verified and an SSO provider (OIDC or SAML) is enabled,
**Require SSO** for it means, for everyone whose email is at that domain:

- Email links and codes, invitations, the invite link, passkeys and GitHub
  don't sign them in. The sign-in page says why and offers the SSO button
  instead. Each refusal is in the audit log.
- Their sessions that didn't start with SSO end when you turn it on (owners'
  sessions stay).
- The last enabled provider can't be disabled or removed while a domain
  requires SSO.

**Break-glass for owners.** If the IdP is down, owners can still sign in with
an email link or `gustwork auth link` (below). The sign-in page answers
everyone the same way, so it doesn't reveal who is an owner, but only owners
get a link. Each such sign-in is in the audit log as a break-glass sign-in. `gustwork auth link` for anyone else at the domain prints
a link that is then refused.

## SCIM provisioning

SCIM lets the IdP create, update and deactivate people in Gustwork, and push
groups, without waiting for them to sign in.

**Settings, Security, SCIM provisioning, New SCIM token.** Pick the identity
provider it provisions for and copy the token (shown once) and the base URL:

| | |
| --- | --- |
| Base URL | `<Gustwork URL>/scim/v2` |
| Authentication | HTTP header, `Authorization: Bearer <token>` |
| Unique identifier | `userName` (the work email) |

Gustwork implements SCIM 2.0 `/Users` and `/Groups` (create, read, filter with
`eq`, replace, patch, delete), plus `/ServiceProviderConfig`, `/ResourceTypes`
and `/Schemas`. Bulk, sorting and ETags aren't supported, and say so in
`/ServiceProviderConfig`.

- **Create** adds an active person with their domain's fallback role (never
  Owner). If someone with that email already exists, for example invited
  earlier, Gustwork links that account instead of making a second one.
- **Update** changes the name and email. A person provisioned by one provider
  can't be changed by another's token.
- **Deactivate** (`active: false`) deprovisions them (below). **Reactivate**
  brings the account back with its role; teams come back through group pushes.
- **Delete** deprovisions them and forgets the link: the IdP then sees a 404,
  and the account stays as removed, so its history keeps its name.
- The last owner can't be deactivated or deleted.
- **Groups**: to have teams and roles follow the groups the IdP pushes, set
  **Groups come from** to *SCIM provisioning* on the provider's Sign-in page
  and map the pushed groups by name. A membership change applies at once, not
  at the next sign-in. Sign-in then leaves groups alone.

Tokens are stored as a hash, can be revoked on the same page, and show when
they were last used. Every change is in the audit log with the source SCIM and
the provider as the actor ("Okta (SCIM)").

### SCIM: Okta

1. In the Gustwork SAML app, **General** > **App Settings** > **Provisioning**:
   *SCIM*. Save.
2. **Provisioning** > **Integration**: SCIM connector base URL = the base URL,
   Unique identifier field = `userName`, supported actions *Push New Users*,
   *Push Profile Updates* and *Push Groups*, Authentication Mode *HTTP Header*
   with the token. **Test Connector Configuration**, then save.
3. **Provisioning** > **To App**: enable *Create Users*, *Update User
   Attributes* and *Deactivate Users*.
4. **Push Groups**: push the groups you map.

Okta pushes changes as they happen, so deactivating someone in Okta blocks them
in Gustwork within seconds.

### SCIM: Entra ID

1. In the Gustwork enterprise application, **Provisioning** > **Get started**,
   mode *Automatic*. Tenant URL = the base URL, Secret Token = the token. **Test
   Connection**, save.
2. **Mappings**: keep the defaults (`userPrincipalName` → `userName`; change it
   to `mail` if that is people's email). For groups, keep *Provision Microsoft
   Entra ID Groups* on and map groups in Gustwork by display name.
3. **Settings** > **Scope**: *Sync only assigned users and groups*. Turn
   **Provisioning Status** on.

Entra ID provisions in cycles of about 40 minutes. To block someone at once,
use **Provision on demand** for them after disabling the account, or **Remove
from organization** in Gustwork.

### SCIM: Google Workspace

Google doesn't provision custom SAML apps (it does so only for apps in its own
catalogue), so there is no SCIM for Google Workspace. Use group mappings from
sign-in or the Directory API, keep **Sign in again every** short, and remove
people in Gustwork when they leave.

### SCIM: OneLogin

With the *SCIM Provisioner with SAML (SCIM v2 Enterprise)* connector:
**Configuration**: SCIM Base URL = the base URL, SCIM Bearer Token = the token,
**Enable** the API connection. **Provisioning**: *Enable provisioning*, untick
the admin approval boxes, and set *When users are deleted* / *suspended* to
*Delete* or *Suspend*. Groups: **Parameters** > *Groups* > include in user
provisioning, and set rules for the groups to push.

### SCIM: JumpCloud

In the Gustwork application, **Identity Management** > **SCIM 2.0**: Base URL =
the base URL, Token Key = the token. **Test Connection**, **Activate**. Turn on
**Group Management** to push the bound user groups.

## Deprovisioning

When the IdP deactivates or deletes someone, or an admin removes them, Gustwork
at once:

- marks them removed, so every page and API call refuses them;
- ends their browser sessions and revokes their CLI and API tokens and pending
  CLI logins;
- revokes their sandbox terminal and SSH access: the worker closes connections
  still open with it within a second;
- takes back the messages they queued for an agent;
- hands back the runs they had taken over, so the agent doesn't wait for a
  hand-back holding a worker and a sandbox. The agent is told they were removed
  and that what they changed may be unfinished; a run of theirs that is
  cancelled (below) ends instead;
- with SCIM, takes them out of every team and drops their business unit admin
  flags, so reactivating them in the IdP gives back only what the IdP grants
  (removal by hand keeps both, so restoring them is one step; a unit's Admins
  tab lists removed admins with a **Removed** badge, to clear them by hand);
- lets their runs finish or cancels them. For SCIM this is **When the IdP
  deactivates someone, their runs** in Settings, Security; removal by hand
  asks each time.

One audit event lists what was taken away.

## Sessions

- The cookie holds a random token; the database stores only its SHA-256.
- A session ends after 14 days without activity and 30 days after sign-in,
  however active. Owners choose both in Settings, Security (**Sign out after
  inactivity** and **Sign in again every**, 1 to 30 days); a shorter "sign in
  again" makes people prove who they are to the IdP more often.
- **Your account** lists your sessions with device, IP address and last
  activity; sign out one, or all others.
- Admins can **Sign out everywhere** for someone on their member page, for a
  stolen laptop or a suspected break-in. It ends their browser sessions,
  revokes their CLI tokens, drops CLI logins they approved that the CLI has
  not picked up yet, and closes their connections to sandboxes. One audit
  event counts them. Removing someone ends all their sessions.

## CLI sign-ins

`gustwork login` tokens expire and carry scopes, chosen when the login is
approved (docs/integrations.md, "The `gustwork` CLI"): 90 days and read and
write by default.

- The member page lists someone's CLI sign-ins with their access, last use
  and expiry. Admins can sign out one there (audited as `cli.token_revoked`,
  naming whose it was) or all with **Sign out everywhere**.
- Tokens made before expiry existed have none. They keep working until the
  owner sets **CLI sign-ins without an expiry stop working on** in Settings,
  Security, Sessions. From the start of that day (UTC) they are refused.
- A token never signs in with the identity provider, so group changes reach it
  only through SCIM, or when it expires and its person signs in again. Without
  SCIM, choose short expiries, or sign the person out everywhere when the IdP
  disables them.

## Break-glass

On the server, `pnpm gustwork auth link <email>` (in Docker:
`docker compose exec worker gustwork auth link <email>`) prints a one-time
sign-in link for anyone in the organization. It works without SMTP and when
the identity provider is down. Each use is written to the audit log
(Sign-in, source CLI) with the server account that ran it. At a domain that
requires SSO it works only for owners (above). The link has no code, and only
another `gustwork auth link` replaces it: nothing typed or asked for on the
sign-in page cancels it. When `GUSTWORK_URL` is another address than the one
saved in the app, it prints the link at both, with the `gustwork url` command that
makes them the same ([The Gustwork URL](#the-gustwork-url)).

## Invitations

Accepting an invitation creates the account; the link works once. It never
signs in as an account that already exists: those people sign in the usual way.
How a new person gets in depends on the link they opened:

- **The link in the email** signs them in and asks them to add a passkey.
  Nobody else has seen it.
- **A link somebody copied** from the **Invite people** dialog doesn't. Whoever
  sent the invitation can open it too, so Gustwork emails a sign-in link to the
  invited address. The shared invite link works the same way (without email, an
  admin gives them a sign-in link).
- **Without email**, or when the invitation couldn't be emailed (the dialog
  says so), the copied link signs them in: there is no other way to reach them.
  Whoever opens it first gets the account.

So someone else may have had an account before its owner did. That is why
someone's **first SSO sign-in** ends everything
that could sign in or act as them from before: browser sessions, passkeys, the
GitHub link, CLI sign-ins and sandbox access. The audit log says what it ended
(**Earlier access ended**). When you turn on SSO for people who already used
Gustwork, tell them that they need to run `gustwork login`, link GitHub and add
their passkey again after they first sign in with it. That includes an owner who
keeps a passkey for the day the identity provider is down. It happens once:
moving to another identity provider later only ends their browser sessions.

## Audit log

Sign-ins and failed sign-ins, each named by its method ("Signed in with a
passkey", "Signed in with GitHub", "Signed in with an email link"...), passkeys
added, renamed and removed, GitHub accounts linked and unlinked, setup,
`gustwork auth link`, `gustwork url`, sign-outs of other
sessions or of someone else, every change on the Security page, and group
mappings with the changes they cause are recorded (docs/audit-log.md).

## Not built yet

SAML single logout, SCIM bulk requests, and "Sign in with GitHub" on hosted
Gustwork.
