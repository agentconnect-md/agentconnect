# OSS Authorization Policy

> **Status:** Implemented
>
> **Scope:** Human Control Plane REST, SSE, and bounded daemon-backed reads.

## 1. Goal

Human authorization had three policy locations:

- organization-role guards in `http/rbac.ts`;
- shareable-resource and session predicates in `http/visibility.ts`;
- a route-local session visibility-change predicate.

The OSS policy now converges in `control-plane/src/authorization/policy.ts`.
Routes may keep readable adapters such as `canView`, but every in-memory
decision delegates to one `can(principal, request)` entry point. Prisma list
filters use the colocated `visibilityWhere` projection of the same resource
rule.

Section 4 defines the current owner exception for shareable resources. Session
audiences remain independently authorized.

## 2. Boundary

The request pipeline remains layered:

1. `humanAuth` authenticates a user, personal key, or OAuth principal.
2. `org-scope` verifies path-organization membership, API-key organization
   binding, and OAuth scope confinement.
3. The OSS authorization policy evaluates organization role, resource
   visibility, and session ownership.
4. The handler executes only after the applicable decisions pass.

Console sign-in is social or SSO, and where the deployment sends sign-in links
([email-link-sign-in.md](email-link-sign-in.md)), a link mailed to an allowed address.
When Logto management credentials are
configured, `humanAuth` enforces that rule rather than trusting the sign-in
experience to: the first time a CP process sees an OIDC subject, before it
provisions a local user, it asks Logto whether the account links a social or
SSO identity, or holds an address a sign-in link is sent to. An account that does neither is refused with
`403 SIGN_IN_IDENTITY_REQUIRED`, whether or not it was provisioned earlier, and
the refusal is remembered for a minute. The reason is that Logto still accepts
a registration with no identifier, a username, or a code-verified email when
the sign-up identifiers are empty, and an email alone does not separate those
accounts from real ones: Microsoft and Telegram sign-ins can carry none. An
address counts only against the deployment's own rule for where a link goes, never
because Logto verified it.
Deployments without management credentials do not run the check.

The policy does not absorb unrelated trust domains:

- daemon and relay WebSocket authentication;
- GitHub repository, git-credential, hook, and review authorization;
- agent-to-agent call policy;
- platform ingress routing;
- daemon reconciliation and other internal unfiltered reads.

Those boundaries have different principals and security invariants. Folding
them into the human Console policy would create a misleading global `can()`.

## 3. Principal, actions, and resources

The current principal is the organization membership context:

```ts
interface ViewCtx {
  userId: string
  role: 'owner' | 'collaborator' | 'viewer'
}
```

The action vocabulary represents the distinct OSS policies that exist today:

| Action                      | Resource facts                                                                         | Baseline decision                                                                                                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `organization.write`        | none                                                                                   | owner or collaborator                                                                                                                                                                    |
| `organization.manage`       | none                                                                                   | owner only                                                                                                                                                                               |
| `usage.attribute.all`       | none                                                                                   | owner only; aggregate usage, independent of session content access                                                                                                                       |
| `resource.view`             | visibility, Selected audience                                                          | organization owner, org-visible, or explicitly selected                                                                                                                                  |
| `resource.edit`             | shareable resource                                                                     | visible and role is not viewer                                                                                                                                                           |
| `resource.sharing.manage`   | shareable resource                                                                     | same as `resource.edit`                                                                                                                                                                  |
| `daemon.key.issue`          | shareable daemon and immutable creator ID                                              | organization owner, or matching creator with current `resource.edit` permission                                                                                                          |
| `session.view`              | tier, owner identity, identity set, external access                                    | org-visible, identity-owned, or admitted by the external audience                                                                                                                        |
| `session.visibility.change` | tier, owner identity, identity set, external provider, thread coordinate, task lineage | identity-owned, not provider-bound, not an `append` session (an unread coordinate counts as one), and not a task (a reserved `subsession:` coordinate with unread lineage counts as one) |

Membership removal uses the target-aware `organization.membership.remove`
action: every role may remove itself, while removing another member requires
the owner role.

The vocabulary can gain finer-grained OSS actions when the product adds a new
role or capability. The principal and resource shapes do not need to change.

`usage.attribute.all` permits organization-wide agent, model, and
time-series breakdowns without resolving session audiences. It grants no
session list, metadata, transcript, or tool-body access. Other members retain
the intersection of resource and session access for usage attribution.
Organization and metering-source totals remain complete for every member.

## 4. Role and visibility

Organization ownership is an administrative role that governs the whole
organization, so an owner sees every shareable resource in it (the owner
exception). No other role widens visibility.

For shareable resources:

```text
visible =
  principal role is owner
  OR resource is organization-visible
  OR principal is explicitly shared

editable = visible AND principal role is not viewer
```

An organization owner therefore can discover, read, edit and re-share every
resource of the organization, selected or not. A collaborator still needs to be
selected on a restricted resource; a viewer stays read-only.

Session visibility is NOT widened: private sessions follow identity ownership
only, and the owner role grants nothing there (session-visibility.md §5).

Invisible point reads and referenced writes preserve their existing
not-found-shaped responses so the policy does not create a resource-existence
oracle.

## 5. List-query equivalence

Collaborator and viewer list queries apply:

```sql
WHERE "orgId" = $orgId
  AND (
    "visibility" = 'org'
    OR "sharedWith" @> ARRAY[$userId]
  )
```

Organization owners omit the visibility filter while retaining `orgId` scoping.
Internal callers that omit the principal use the same org-scoped form for daemon
reconciliation, placement, and other operations serving restricted resources.

The SQL projection and in-memory `resource.view` rule are colocated and covered
by the same truth-table tests. Paginated queries must not post-filter an
already-sized page.

## 6. Audience repair on member removal

`sharedWith` is the explicit audience for a restricted resource, in addition to
the role-based owner exception;
`createdByUserId` remains immutable creation attribution and never bypasses
membership or visibility. Daemon-key issuance uses it only together with current
edit permission; a creator removed from the audience cannot recover access by
requesting another key.
Removing a member prunes their ID from every Selected visibility carrier before
deleting the membership. If an audience would otherwise become empty, removal
adds a deterministic current organization owner while keeping the resource
Selected. Any member may remove their own membership; removing another member
requires the Owner role.

Owner demotion, removal, and invited-identity role merge first lock the
organization `FOR NO KEY UPDATE`, then recheck the actor's membership and any
required owner role before locking the affected memberships. This serializes
competing last-owner transitions without conflicting with ordinary resource
writers' parent `FOR KEY SHARE`. Removal selects its audience-repair member from an
authoritative membership snapshot inside that transaction before scanning
resources. Resource creates and sharing writes hold shared membership locks and
recheck the actor and requested audience members inside their own
resource-write transaction. A queued write therefore cannot persist a departed
stable user ID, and a repair member cannot lose owner status before removal
commits.

## 7. Verification

Focused verification covers:

- the action/role matrix;
- shareable-resource visibility and editing across every role;
- session read and visibility-change semantics;
- equality between human SQL filtering and `resource.view`;
- route-level 404/403 behavior for list, point read, derived credentials,
  referenced writes, usage, SSE, and MCP tool access;
- unchanged unfiltered daemon/orchestration reads.
