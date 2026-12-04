# Company permissions: individual permissions, default roles, custom roles

Date: 2026-12-04. Owner decisions in conversation (Dec 1 to Dec 4).

## Why
Company roles today are fixed bundles checked by name ("is this person an Admin?"). The owner wants
roles to be starting sets of individual permissions that can be added to or taken away per person,
"global admins" who can grant anything without holding everything, finance kept apart from
management, and plan creation that can go through requests and approval.

## Goals
- Every company check asks "does this person have permission X (here)?", never "is their role Y?".
- Roles are default permission sets; any person can have permissions added or removed.
- Global admins (Owner, Super Admin) can grant any permission to anyone, themselves included,
  without holding them all by default.
- Custom roles: named bundles saved by people who may grant.
- Plan creation in company workspaces by request and approval, or freely, per permission.

## Non-goals
- Per-plan roles (plan manager, editor, commenter, viewer) stay as they are.
- Single sign-on and billing themselves (later phases); their permissions exist now so roles are ready.

## Anti-goals
- Anyone granting a permission they couldn't use themselves (except global admins).
- A company left with nobody able to grant, or the Owner losing ownership other than by transfer.
- Wage amounts in the audit log.

## Decisions (owner)
- Owner is the only owner: seats and billing, delete the company, transfer ownership. Not grantable.
- Super Admin: global admin (grant any permission) plus management; no ownership.
- Admin: management by default; may grant management permissions they hold, nothing else.
- Finance Admin: finance by default; finance permissions are granted only by global admins.
- Defaults can be removed per person as well as added.
- New default roles Security Admin and PMO. Custom roles now.
- Plan creation: three permissions (request, create freely, approve/deny). Members request by default.
- Use AI: on by default for everyone except Guests.

## Permissions
Each has a key, a plain name and a group. Scope: company-wide, except where a role limits it to the
person's own department (a Department admin's department is the set of company workspaces they belong
to, as today) (Department admin; custom roles may also be "limited to their department").

| Group | Key | Plain name |
|---|---|---|
| Ownership | `own` | Seats, billing, delete or transfer the company (Owner only, not grantable) |
| Granting | `grant.any` | Grant any permission (global admin) |
| Granting | `grant.management` | Grant management permissions you hold |
| People | `people.invite` | Invite people and import lists |
| People | `people.edit` | Change roles, departments and permissions (within what you may grant) |
| People | `people.offboard` | Deactivate and offboard people |
| People | `people.join` | Approve people joining from the company's domain |
| People | `people.guests` | Manage guests |
| Plans | `plans.request` | Request a new company plan |
| Plans | `plans.create` | Create company plans freely |
| Plans | `plans.approve` | Approve or deny plan requests |
| Plans | `plans.master` | Create master plans |
| Plans | `plans.seeAll` | See every company plan (read only) |
| Plans | `plans.manageAll` | Archive, restore, delete any company plan; recover orphaned plans |
| Plans | `workspaces.manage` | Create and remove workspaces |
| Sharing | `share.outside` | Invite outside people to plans (within company rules) |
| Sharing | `share.links` | Create public share links |
| Sharing | `share.download` | Download plan files and calendars |
| Sharing | `data.export` | Export company data |
| Finance | `finance.wages` | See and set wages and department rates |
| Finance | `finance.budgets` | See every company budget |
| Finance | `finance.budgetAccess` | Manage who can see any company plan's budget |
| Finance | `finance.time` | See and export everyone's logged time (hours) |
| AI | `ai.use` | Use AI |
| AI | `ai.credits` | Manage AI credits and limits |
| AI | `ai.spending` | See AI spending |
| Security | `security.rules` | Company rules and settings |
| Security | `security.domains` | Verify and remove domains |
| Security | `security.sessions` | See sessions and sign people out |
| Security | `security.audit` | Read the audit log |
| Security | `security.settings` | Security settings (required multi-factor sign-in; SSO later) |
| Security | `security.connections` | Slack and Teams, imports from other tools |
| Support | `support.inbox` | Answer the company support inbox |
| Support | `support.safety` | See safety cases about the company |

Management permissions (grantable by `grant.management` holders, only those they hold
themselves): People, Plans, Sharing, Security, Support, `ai.use`, `ai.credits`, `ai.spending`.
Finance permissions and `grant.*` are grantable only by `grant.any` holders. `own` is never grantable.

## Default roles
| Role | Defaults |
|---|---|
| Owner | `own`, `grant.any`, `finance.budgets`, all People, Plans, Sharing, Security, Support, AI |
| Super Admin | `grant.any`, all People, Plans, Sharing, Security, Support, AI |
| Admin | `grant.management`, all People, Plans, Sharing, `security.rules/domains/sessions/connections`, Support, AI |
| Finance Admin | all Finance, `ai.spending`, `plans.seeAll`, `plans.request`, `ai.use` |
| Security Admin | `security.*`, `people.offboard`, `plans.request`, `ai.use` |
| PMO | `plans.seeAll`, `plans.master`, `plans.create`, `plans.approve`, `finance.time`, `ai.use` |
| Department admin | People, Plans (incl. `plans.manageAll`) and Sharing, limited to their department; `grant.management`; `ai.use` |
| Helpdesk | `support.inbox`, `security.sessions`, `people.invite` (resend only), `plans.request`, `ai.use` |
| Auditor | `security.audit`, `plans.seeAll`, `plans.request`, `ai.use` |
| Member | `plans.request`, `share.outside`, `share.links`, `share.download`, `ai.use` (company rules still restrict sharing, e.g. Strict) |
| Guest | `share.download` for the plans they are invited to (if company rules allow); nothing else; can't be given other permissions or custom roles |
(The Owner sees every company budget by default but not wages; Super Admin holds no Finance
permissions by default. Both may grant themselves any Finance permission, which is audited.)

## Person's permissions
Role defaults, plus added, minus removed. The person panel shows all three. Custom roles are named
saved bundles (name, permissions, optional "limited to their department"), created and edited by
`grant.any` holders, or `grant.management` holders when the bundle holds only management permissions
they hold. Changing a custom role updates everyone who has it (preview first: "affects 12 people").

## Grant rules and guardrails
- Changing someone's role counts as granting every permission the new role adds; deleting or editing a
  custom role counts as granting what its holders gain; undo re-checks the same rules for each person.
- Department-limited holders can only give department-limited access, and only to people in their
  department; custom roles they create are always "limited to their department".
- You can only change, deactivate or offboard someone if you could grant every permission they hold
  (never act on someone more powerful), and never the Owner.
- Ownership moves only by transfer: the Owner picks an active member, who becomes Owner; the old Owner
  becomes Super Admin. Audited.
- You may give or take a permission only if you may grant it (see above) and the person isn't the
  Owner (only the Owner changes the Owner's permissions, apart from `own`, which never changes).
- At least one active person must keep `grant.any` (the Owner always does).
- Every change is audited: who, what permission, for whom; never amounts.
- Changes take effect on the next request; open live connections re-check on the next message.

## Plan requests
- `plans.request` holders see "Request a plan" instead of "New plan" in company workspaces: they
  make the plan as usual (template, AI, paste), and it is saved as a request (title, workspace, the
  plan text, an optional note) instead of a plan.
- `plans.approve` holders (for that workspace's department when limited) get a notification and a
  "Plan requests" list (Home and the admin console): open the request's preview, approve (the plan is
  created, the requester becomes its manager) or deny with a reason. The requester is told either way.
- `plans.create` holders make plans directly, as today. Personal workspaces are unaffected.
- Nobody approves their own request (four-eyes). The requester becomes the plan's maker.
- `plans.master` holders may create the plans inside a master plan when they import it, without
  `plans.create`.

## Existing companies
Existing role names map to the new roles with the defaults above; nobody loses access they had,
except Admins no longer automatically seeing budgets or wages (owner decision).

## Left to the builder
Storage shape (role + added/removed lists per member, a custom roles table), migration numbering,
wording, and exact UI layout of the permission editor.
