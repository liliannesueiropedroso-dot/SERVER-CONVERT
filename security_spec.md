# Security Specification (PortForge)

## Data Invariants
1. A `UserProfile` at `/users/{userId}` can only be read, created, or updated by the authenticated, email-verified user whose `request.auth.uid == userId`. Contains PII (`email`), so it is strictly owner-isolated.
2. A `GameProject` at `/projects/{projectId}` requires an authenticated, email-verified `ownerId == request.auth.uid`. Every `list` query must enforce `resource.data.ownerId == request.auth.uid`. `ownerId` and `createdAt` are immutable.
3. An `ExportRecord` at `/projects/{projectId}/exports/{exportId}` is a subcollection under a `GameProject` that must exist and belong to `request.auth.uid` (Master Gate relational check via `get()`). Exports are append-only/deletable by owner (no updates allowed).
4. All IDs must match `^[a-zA-Z0-9_\-]+$` with length `<= 128`. All timestamps must equal `request.time`. All strings and arrays have explicit size bounds.

## Dirty Dozen Payloads (Expected: PERMISSION_DENIED)
1. Unauthenticated read of `/users/alice`
2. Authenticated user `bob` reading `/users/alice` (cross-user PII read)
3. Unverified email user creating `/projects/p1`
4. User `bob` creating `/projects/p1` with `ownerId: "alice"` (identity spoofing)
5. User `alice` creating `/projects/p1` with extra shadow field `{ isAdmin: true }`
6. User `alice` creating `/projects/bad$id!` with invalid path variable ID
7. User `alice` creating `/projects/p1` with `steamAppId: "not-a-number"`
8. User `alice` creating `/projects/p1` with `androidPackageId: "INVALID PACKAGE"`
9. User `alice` creating `/projects/p1` with forged `createdAt` timestamp (not `request.time`)
10. User `alice` updating `/projects/p1` to mutate `ownerId` or `createdAt`
11. User `bob` listing `/projects` without `where('ownerId', '==', bob)` constraint
12. User `bob` creating `/projects/p1/exports/e1` under `alice`'s project `p1`
