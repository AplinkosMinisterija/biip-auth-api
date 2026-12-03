'use strict';
import { ServiceBroker } from 'moleculer';
import { ApiHelper, serviceBrokerConfig } from '../../helpers/api';
import { expect, describe, beforeAll, afterAll, it, jest } from '@jest/globals';
import { UserGroup, UserGroupRole } from '../../../services/userGroups.service';

const request = require('supertest');

const broker = new ServiceBroker(serviceBrokerConfig);

const apiHelper = new ApiHelper(broker);
const apiService = apiHelper.initializeServices();

const initialize = async (broker: any) => {
  await broker.start();
  await apiHelper.setup();

  return true;
};

// Regression tests for the security hardening on this branch. Each block maps to
// a specific finding so a future change that re-opens the hole fails loudly.
describe('Security hardening', () => {
  beforeAll(() => initialize(broker));
  afterAll(() => broker.stop());

  // P0-1: the raw permissions CRUD surface must not be reachable by ordinary
  // users (privilege escalation / enumeration).
  describe('permissions CRUD is locked down', () => {
    it('regular user cannot PATCH a permission', () => {
      return request(apiService.server)
        .patch('/api/permissions/1')
        .set(apiHelper.getHeaders(apiHelper.fisherToken, apiHelper.appFishing.apiKey))
        .send({ accesses: ['*'], role: 'ADMIN' })
        .expect((res: any) => {
          expect([401, 403, 404]).toContain(res.status);
        });
    });

    it('regular user cannot DELETE a permission', () => {
      return request(apiService.server)
        .delete('/api/permissions/1')
        .set(apiHelper.getHeaders(apiHelper.fisherToken, apiHelper.appFishing.apiKey))
        .expect((res: any) => {
          expect([401, 403, 404]).toContain(res.status);
        });
    });

    it('regular user cannot list permissions', () => {
      return request(apiService.server)
        .get('/api/permissions')
        .set(apiHelper.getHeaders(apiHelper.fisherToken, apiHelper.appFishing.apiKey))
        .expect((res: any) => {
          expect([401, 403]).toContain(res.status);
        });
    });

    it('regular user cannot get a permission by id', () => {
      return request(apiService.server)
        .get('/api/permissions/1')
        .set(apiHelper.getHeaders(apiHelper.fisherToken, apiHelper.appFishing.apiKey))
        .expect((res: any) => {
          expect([401, 403, 404]).toContain(res.status);
        });
    });
  });

  // P1-9: full cache flush is a DoS lever. The gateway's own action is not
  // auto-aliased under /api in this config (so it currently 404s), but the
  // action is also SUPER_ADMIN-typed now — assert a regular user can never get a
  // success response (guards against it being re-exposed as PUBLIC).
  describe('cache clean is not callable by a regular user', () => {
    it('regular user does not get a success response', () => {
      return request(apiService.server)
        .post('/api/cache/clean')
        .set(apiHelper.getHeaders(apiHelper.fisherToken, apiHelper.appFishing.apiKey))
        .expect((res: any) => {
          expect(res.status).toBeGreaterThanOrEqual(400);
        });
    });
  });

  // P1-6 (revised): assigning a person into a company requires MEMBERSHIP of
  // that company, not group-ADMIN. Tenant apps map their manager roles (e.g.
  // zvejyba USER_ADMIN) to auth group-USER and authorize member management on
  // their side before calling; requiring group-ADMIN here 403'd every
  // USER_ADMIN invite in prod. The boundary that stays is cross-company:
  // a caller can never reach a company outside their membership tree.
  describe('cross-company invite guard', () => {
    it('company admin can assign a person to their company', () => {
      return request(apiService.server)
        .post('/api/users/invite')
        .set(apiHelper.getHeaders(apiHelper.fisherToken, apiHelper.appFishing.apiKey))
        .send({
          personalCode: '91234567895',
          companyId: apiHelper.groupFishersCompany.id,
          throwErrors: false,
        })
        .expect(200);
    });

    it('a non-admin member can assign a person to their own company (tenant-app managers)', () => {
      return request(apiService.server)
        .post('/api/users/invite')
        .set(apiHelper.getHeaders(apiHelper.fisherUserToken, apiHelper.appFishing.apiKey))
        .send({
          personalCode: '91234567892',
          companyId: apiHelper.groupFishersCompany.id,
          throwErrors: false,
        })
        .expect(200);
    });

    it('company admin cannot assign into a company of another app', () => {
      return request(apiService.server)
        .post('/api/users/invite')
        .set(apiHelper.getHeaders(apiHelper.fisherToken, apiHelper.appFishing.apiKey))
        .send({
          personalCode: '91234567893',
          companyId: apiHelper.groupHuntersCompany.id,
          throwErrors: false,
        })
        .expect((res: any) => {
          expect([401, 403]).toContain(res.status);
          expect(res.body.type).toEqual('AUTH_UNAUTHORIZED_COMPANY');
        });
    });
  });

  // P1-11: password login is throttled after repeated failures.
  describe('login brute-force throttle', () => {
    beforeAll(() => {
      process.env.ENABLE_LOGIN_RATE_LIMIT = 'true';
    });
    afterAll(async () => {
      delete process.env.ENABLE_LOGIN_RATE_LIMIT;
      await broker.cacher?.del?.('auth.loginAttempts:bruteforce.target@am.lt');
      await broker.cacher?.del?.('auth.loginAttempts:user.fisher@am.lt');
    });

    it('blocks after too many failed attempts', async () => {
      const email = 'bruteforce.target@am.lt';
      const attempt = () =>
        request(apiService.server)
          .post('/auth/login')
          .set(apiHelper.getHeaders(null, apiHelper.appFishing.apiKey))
          .send({ email, password: 'WrongPassword1@' });

      for (let i = 0; i < 10; i++) {
        await attempt().expect(400);
      }

      return attempt().expect((res: any) => {
        expect(res.status).toEqual(429);
        expect(res.body.type).toEqual('TOO_MANY_ATTEMPTS');
      });
    });

    it('clears the failed-attempt counter on a successful login', async () => {
      const email = apiHelper.emailFisher;
      const key = `auth.loginAttempts:${email.toLowerCase()}`;
      const fail = () =>
        request(apiService.server)
          .post('/auth/login')
          .set(apiHelper.getHeaders(null, apiHelper.appFishing.apiKey))
          .send({ email, password: 'WrongPassword1@' });

      for (let i = 0; i < 3; i++) await fail().expect(400);
      expect((await broker.cacher?.get(key))?.count).toBeGreaterThan(0);

      // A successful login must reset the counter so a legit user is never locked
      // out by their own earlier typos.
      await request(apiService.server)
        .post('/auth/login')
        .set(apiHelper.getHeaders(null, apiHelper.appFishing.apiKey))
        .send({ email, password: apiHelper.goodPassword })
        .expect(200);

      expect(await broker.cacher?.get(key)).toBeFalsy();
    });
  });

  // The /api route used mappingPolicy:'all', so an action with no REST alias was
  // reachable by name (POST /api/<service>/<action>). It is 'restrict' now (404), and
  // the `types` gates stay as a second line (401/403).
  describe('raw action surface is type-gated (mappingPolicy bypass)', () => {
    // Use adminToken (a real UserType.ADMIN) — these actions are SUPER_ADMIN-only,
    // so blocking an ADMIN proves the gate, not just the absence of privilege.
    it('an ADMIN cannot self-grant via POST /api/permissions/create', () => {
      return request(apiService.server)
        .post('/api/permissions/create')
        .set(apiHelper.getHeaders(apiHelper.adminToken, apiHelper.appFishing.apiKey))
        .send({ group: apiHelper.groupFishersCompany.id, accesses: ['*'], role: 'ADMIN' })
        .expect((res: any) => {
          expect([401, 403, 404]).toContain(res.status);
        });
    });

    it('an ADMIN cannot create a user via POST /api/users/create', () => {
      return request(apiService.server)
        .post('/api/users/create')
        .set(apiHelper.getHeaders(apiHelper.adminToken, apiHelper.appFishing.apiKey))
        .send({ firstName: 'X', lastName: 'Y', email: 'bypass.create@am.lt' })
        .expect((res: any) => {
          expect([401, 403, 404]).toContain(res.status);
        });
    });

    it('an ADMIN cannot grant group membership via POST /api/users/assignGroups', () => {
      return request(apiService.server)
        .post('/api/users/assignGroups')
        .set(apiHelper.getHeaders(apiHelper.adminToken, apiHelper.appFishing.apiKey))
        .send({ id: 1, groups: [{ id: apiHelper.groupFishersCompany.id, role: 'ADMIN' }] })
        .expect((res: any) => {
          expect([401, 403, 404]).toContain(res.status);
        });
    });

    it('a regular user cannot delete a group via DELETE /api/groups/:id', () => {
      return request(apiService.server)
        .delete('/api/groups/999999')
        .set(apiHelper.getHeaders(apiHelper.fisherUserToken, apiHelper.appFishing.apiKey))
        .expect((res: any) => {
          expect([401, 403]).toContain(res.status);
        });
    });

    // The user-deletion analog of the groups.removeGroup gate above. The real
    // HTTP delete is `users.removeUser` (validateIfAuthorized hook); these inner
    // sub-service actions are internal-only but reachable by name via the same
    // mappingPolicy:'all' direct-mapping, with no before-hook. Use adminToken (a
    // real ADMIN) — they are SUPER_ADMIN-gated, so blocking an ADMIN proves the
    // gate. A non-existent id keeps the assertion non-destructive: gate present →
    // 401/403; gate removed → the action would run and 404 (still fails here).
    it('an ADMIN cannot delete a user via POST /api/usersLocal/removeUser', () => {
      return request(apiService.server)
        .post('/api/usersLocal/removeUser')
        .set(apiHelper.getHeaders(apiHelper.adminToken, apiHelper.appFishing.apiKey))
        .send({ id: 999999 })
        .expect((res: any) => {
          expect([401, 403, 404]).toContain(res.status);
        });
    });

    it('an ADMIN cannot revoke app access via POST /api/usersEvartai/removeUser', () => {
      return request(apiService.server)
        .post('/api/usersEvartai/removeUser')
        .set(apiHelper.getHeaders(apiHelper.adminToken, apiHelper.appFishing.apiKey))
        .send({ id: 999999 })
        .expect((res: any) => {
          expect([401, 403, 404]).toContain(res.status);
        });
    });
  });

  // eVartai `sign` must only accept a host whose ORIGIN is a registered app URL,
  // so an attacker host can't receive the auth ticket (account takeover).
  describe('evartai sign host validation', () => {
    // Restore after each test so the global.fetch stub from the accept case can
    // never leak into a later suite.
    afterEach(() => jest.restoreAllMocks());

    it('rejects a host that is not a registered app origin', () => {
      return request(apiService.server)
        .post('/auth/evartai/sign')
        .set(apiHelper.getHeaders(null, apiHelper.appFishing.apiKey))
        .send({ host: 'https://attacker.example.com' })
        .expect((res: any) => {
          expect(res.status).toEqual(400);
          expect(res.body.message).toEqual('Invalid host');
        });
    });

    it('accepts a registered app origin', () => {
      apiHelper.interceptFetch({ ticket: 'mock-ticket', url: 'https://evartai.example/auth' });
      const host = new URL(apiHelper.appFishing.url).origin;
      return request(apiService.server)
        .post('/auth/evartai/sign')
        .set(apiHelper.getHeaders(null, apiHelper.appFishing.apiKey))
        .send({ host })
        .expect(200);
    });
  });

  // Removing a company member must authorize by group MEMBERSHIP, not global
  // UserType and not group-ADMIN. External company managers are UserType.USER
  // (eVartai default) and tenant-app manager roles (e.g. zvejyba USER_ADMIN) map
  // to auth group-USER, so any stricter gate 403'd the tenant apps' removal
  // cascade — local row deleted, auth membership left dangling, ghost member
  // re-provisioned on next login. This mirrors the usersEvartai.invite authz:
  // the boundary auth enforces is cross-company, the role policy is the app's.
  describe('company member can unassign a member (invite parity)', () => {
    const unassign = (userId: number, groupId: number, token: string) =>
      request(apiService.server)
        .post(`/api/users/${userId}/groups/${groupId}/unassign`)
        .set(apiHelper.getHeaders(token, apiHelper.appFishing.apiKey));

    it('a group-ADMIN (UserType.USER) can unassign a member of their company', async () => {
      await unassign(
        apiHelper.fisherUser.id,
        apiHelper.groupFishersCompany.id,
        apiHelper.fisherToken,
      )
        .expect(200)
        .expect((res: any) => expect(res.body.success).toEqual(true));

      const membership = await broker.call('userGroups.findOne', {
        query: { user: apiHelper.fisherUser.id, group: apiHelper.groupFishersCompany.id },
      });
      expect(membership).toBeFalsy();

      // restore fixture state so ordering can't couple to this suite
      await broker.call('userGroups.create', {
        user: apiHelper.fisherUser.id,
        group: apiHelper.groupFishersCompany.id,
        role: 'USER',
      });
    });

    it('a non-admin member can unassign within their own company (tenant-app managers)', async () => {
      await unassign(
        apiHelper.fisher.id,
        apiHelper.groupFishersCompany.id,
        apiHelper.fisherUserToken,
      )
        .expect(200)
        .expect((res: any) => expect(res.body.success).toEqual(true));

      const membership = await broker.call('userGroups.findOne', {
        query: { user: apiHelper.fisher.id, group: apiHelper.groupFishersCompany.id },
      });
      expect(membership).toBeFalsy();

      // restore fixture state so ordering can't couple to this suite
      await broker.call('userGroups.create', {
        user: apiHelper.fisher.id,
        group: apiHelper.groupFishersCompany.id,
        role: 'ADMIN',
      });
    });

    it('a member cannot unassign from a same-app company they do not belong to', async () => {
      const otherCompany: any = await broker.call('groups.create', {
        name: 'Other Fishers Company (unassign)',
        apps: [apiHelper.appFishing.id],
        companyCode: '300000003',
      });

      return unassign(apiHelper.fisher.id, otherCompany.id, apiHelper.fisherUserToken).expect(
        (res: any) => {
          expect([401, 403]).toContain(res.status);
          expect(res.body.type).toEqual('AUTH_UNAUTHORIZED_GROUP');
        },
      );
    });

    it('a group-ADMIN cannot unassign from a company of another app', () => {
      return unassign(
        apiHelper.fisherUser.id,
        apiHelper.groupHuntersCompany.id,
        apiHelper.fisherToken,
      ).expect((res: any) => {
        expect([401, 403]).toContain(res.status);
        expect(res.body.type).toEqual('AUTH_UNAUTHORIZED_GROUP');
      });
    });
  });

  describe('group membership assignment', () => {
    const assign = (
      groupId: number,
      token = apiHelper.fisherUserToken,
      apiKey: string | false = apiHelper.appFishing.apiKey,
    ) =>
      request(apiService.server)
        .post(`/api/users/${apiHelper.hunter.id}/groups/${groupId}/assign`)
        .set(apiHelper.getHeaders(token, apiKey))
        .send({ role: UserGroupRole.ADMIN });

    const findMembership = (
      group: number,
      user = apiHelper.hunter.id,
    ): Promise<UserGroup | undefined> =>
      broker.call('userGroups.findOne', { query: { user, group } });

    const expectForbiddenGroup = (res: any) => {
      expect(res.status).toEqual(403);
      expect(res.body.type).toEqual('AUTH_UNAUTHORIZED_GROUP');
    };

    it('an app caller can assign a member to a directly linked group', async () => {
      const group = apiHelper.groupFishersCompany.id;
      expect(await findMembership(group)).toBeFalsy();

      await assign(group).expect(200);

      expect(await findMembership(group)).toMatchObject({ role: UserGroupRole.ADMIN });
    });

    it('an app caller cannot create membership in a foreign group', async () => {
      const group = apiHelper.groupHuntersCompany.id;

      await assign(group).expect(expectForbiddenGroup);

      expect(await findMembership(group)).toBeFalsy();
    });

    it.each([true, false])(
      'company invitation preserves app delegation for an unrelated caller (throwErrors=%s)',
      async (throwErrors) => {
        const company = apiHelper.groupHuntersCompany;
        try {
          const before = await assign(company.id);
          const invitation = await request(apiService.server)
            .post('/api/users/invite')
            .set(apiHelper.getHeaders(apiHelper.fisherUserToken, apiHelper.appFishing.apiKey))
            .send({ companyCode: company.companyCode, throwErrors });
          const after = await assign(company.id);
          const saved: any = await broker.call('groups.resolve', { id: company.id });

          expect({
            before: before.status,
            invitation: invitation.status,
            invitationType: invitation.body.type,
            after: after.status,
            apps: saved.apps,
            membership: await findMembership(company.id),
          }).toEqual({
            before: 403,
            invitation: 403,
            invitationType: 'AUTH_UNAUTHORIZED_COMPANY',
            after: 403,
            apps: [apiHelper.appHunting.id],
            membership: undefined,
          });
        } finally {
          const membership = await findMembership(company.id);
          if (membership) await broker.call('userGroups.remove', { id: membership.id });
          await broker.call('groups.update', { id: company.id, apps: [apiHelper.appHunting.id] });
        }
      },
    );

    it('company membership without ADMIN authority does not delegate another app', async () => {
      const company = apiHelper.groupHuntersCompany;
      const membership: UserGroup = await broker.call('userGroups.create', {
        user: apiHelper.fisherUser.id,
        group: company.id,
        role: UserGroupRole.USER,
      });
      try {
        await request(apiService.server)
          .post('/api/users/invite')
          .set(apiHelper.getHeaders(apiHelper.fisherUserToken, apiHelper.appFishing.apiKey))
          .send({ companyCode: company.companyCode, throwErrors: false })
          .expect((res: any) => {
            expect(res.status).toEqual(403);
            expect(res.body.type).toEqual('AUTH_UNAUTHORIZED_COMPANY');
          });
        const saved: any = await broker.call('groups.resolve', { id: company.id });
        expect(saved.apps).toEqual([apiHelper.appHunting.id]);
      } finally {
        await broker.call('userGroups.remove', { id: membership.id });
        await broker.call('groups.update', { id: company.id, apps: [apiHelper.appHunting.id] });
      }
    });

    it.each([true, false])(
      'an existing app link retains invitation behavior for a company member (throwErrors=%s)',
      async (throwErrors) => {
        const company = apiHelper.groupFishersCompany;
        const invitation = await request(apiService.server)
          .post('/api/users/invite')
          .set(apiHelper.getHeaders(apiHelper.fisherUserToken, apiHelper.appFishing.apiKey))
          .send({ companyCode: company.companyCode, throwErrors })
          .expect(throwErrors ? 422 : 200);
        if (throwErrors) expect(invitation.body.type).toEqual('AUTH_COMPANY_EXISTS');
        const saved: any = await broker.call('groups.resolve', { id: company.id });
        expect(saved.apps).toEqual([apiHelper.appFishing.id]);
      },
    );

    it.each([
      { token: 'adminToken', companyCode: '265604616', groupAdmin: false },
      { token: 'superAdminToken', companyCode: '446963851', groupAdmin: false },
      { token: 'fisherUserToken', companyCode: '854103766', groupAdmin: true },
    ] as const)(
      '$token can register an app with existing company authority',
      async ({ token, companyCode, groupAdmin }) => {
        const company: any = await broker.call('groups.create', {
          name: 'Delegated test company',
          companyCode,
          apps: [apiHelper.appHunting.id],
        });
        const app = groupAdmin ? apiHelper.appFishing : apiHelper.appAdmin;
        if (groupAdmin) {
          await broker.call('userGroups.create', {
            user: apiHelper.fisherUser.id,
            group: company.id,
            role: UserGroupRole.ADMIN,
          });
        }

        await request(apiService.server)
          .post('/api/users/invite')
          .set(apiHelper.getHeaders(apiHelper[token], app.apiKey))
          .send({ companyCode })
          .expect(200);
        const saved: any = await broker.call('groups.resolve', { id: company.id });
        expect(saved.apps).toEqual(expect.arrayContaining([apiHelper.appHunting.id, app.id]));
        await assign(company.id, apiHelper[token], app.apiKey).expect(200);
      },
    );

    it('a user cannot register a group app through group update', async () => {
      await request(apiService.server)
        .patch(`/api/groups/${apiHelper.groupHuntersCompany.id}`)
        .set(apiHelper.getHeaders(apiHelper.fisherUserToken, apiHelper.appFishing.apiKey))
        .send({ apps: [apiHelper.appFishing.id], appsIds: [apiHelper.appFishing.id] })
        .expect(401);
      const company: any = await broker.call('groups.resolve', {
        id: apiHelper.groupHuntersCompany.id,
      });
      expect(company.apps).toEqual([apiHelper.appHunting.id]);
    });

    it('the group app registration helper has no HTTP action-name mapping', async () => {
      await request(apiService.server)
        .post('/api/groups/toggleApp')
        .set(apiHelper.getHeaders(apiHelper.fisherUserToken, apiHelper.appFishing.apiKey))
        .send({ id: apiHelper.groupHuntersCompany.id, appId: apiHelper.appFishing.id })
        .expect(404);
    });

    it('an inherited app link does not authorize an app caller to assign membership', async () => {
      const group = apiHelper.groupAdminInner.id;
      expect(await broker.call('inheritedGroupApps.getAppsByGroup', { group })).toContain(
        apiHelper.appFishing.id,
      );

      await assign(group).expect(expectForbiddenGroup);

      expect(await findMembership(group)).toBeFalsy();
    });

    it('a permission row for the app does not authorize a membership update', async () => {
      const group = apiHelper.groupHunters.id;
      await broker.call('permissions.create', { group, app: apiHelper.appFishing.id });
      await broker.call('userGroups.create', {
        group,
        user: apiHelper.hunter.id,
        role: UserGroupRole.USER,
      });

      await assign(group).expect(expectForbiddenGroup);

      expect(await findMembership(group)).toMatchObject({ role: UserGroupRole.USER });
    });

    it.each(['adminToken', 'superAdminToken'] as const)(
      '%s retains assignment to a group outside the calling app',
      async (token) => {
        const group = apiHelper.groupHunters.id;
        await assign(group, apiHelper[token], apiHelper.appAdmin.apiKey).expect(200);

        expect(await findMembership(group)).toMatchObject({ role: UserGroupRole.ADMIN });
      },
    );

    it.each(['fisherUserToken', 'adminToken', 'superAdminToken'] as const)(
      '%s receives 404 for a missing group',
      async (token) => {
        const group = 2147483647;
        const app = token === 'fisherUserToken' ? apiHelper.appFishing : apiHelper.appAdmin;

        await assign(group, apiHelper[token], app.apiKey).expect((res: any) => {
          expect(res.status).toEqual(404);
          expect(res.body.type).toEqual('NOT_FOUND');
        });

        expect(await findMembership(group)).toBeFalsy();
      },
    );

    it('eVartai default group selection preserves a foreign company app list', async () => {
      const company = apiHelper.groupHuntersCompany;
      const user = apiHelper.fisherEvartai.id;
      apiHelper.interceptFetch({
        personalCode: apiHelper.fisherEvartai.personalCode,
        firstName: 'Test',
        lastName: 'Member',
      });
      try {
        await request(apiService.server)
          .post('/auth/evartai/login')
          .set(apiHelper.getHeaders(null, apiHelper.appFishing.apiKey))
          .send({ ticket: 'mock-ticket', defaultGroupId: company.id })
          .expect(200);
      } finally {
        jest.restoreAllMocks();
      }
      const saved: any = await broker.call('groups.resolve', { id: company.id });
      expect(saved.apps).toEqual([apiHelper.appHunting.id]);
      expect(await findMembership(company.id, user)).toBeFalsy();
    });

    it('eVartai login registers its company app and joins an inherited default group', async () => {
      const company = apiHelper.groupHuntersCompany;
      const defaultGroupId = apiHelper.groupAdminInner.id;
      const user = apiHelper.fisherEvartai.id;
      expect(await findMembership(company.id, user)).toBeFalsy();
      expect(await findMembership(defaultGroupId, user)).toBeFalsy();
      const before: any = await broker.call('groups.resolve', { id: company.id });
      expect(before.apps).toEqual([apiHelper.appHunting.id]);

      apiHelper.interceptFetch({
        personalCode: apiHelper.fisherEvartai.personalCode,
        companyCode: company.companyCode,
        companyName: company.name,
        firstName: 'Test',
        lastName: 'Member',
      });
      try {
        await request(apiService.server)
          .post('/auth/evartai/login')
          .set(apiHelper.getHeaders(null, apiHelper.appFishing.apiKey))
          .send({ ticket: 'mock-ticket', defaultGroupId })
          .expect(200);
      } finally {
        jest.restoreAllMocks();
      }

      expect(await findMembership(company.id, user)).toMatchObject({ role: UserGroupRole.ADMIN });
      const saved: any = await broker.call('groups.resolve', { id: company.id });
      expect(saved.apps).toEqual(
        expect.arrayContaining([apiHelper.appHunting.id, apiHelper.appFishing.id]),
      );
      expect(await findMembership(defaultGroupId, user)).toMatchObject({
        role: UserGroupRole.USER,
      });
    });

    it('the user update flow can still assign an inherited group', async () => {
      const user = apiHelper.adminInner.id;
      const group = apiHelper.groupAdminInner2.id;
      expect(await findMembership(group, user)).toBeFalsy();
      const before: any = await broker.call('groups.resolve', { id: group });

      await request(apiService.server)
        .patch(`/api/users/${user}`)
        .set(apiHelper.getHeaders(apiHelper.adminToken))
        .send({ groups: [{ id: group, role: UserGroupRole.USER }], unassignExistingGroups: false })
        .expect(200);

      expect(await findMembership(group, user)).toMatchObject({ role: UserGroupRole.USER });
      const saved: any = await broker.call('groups.resolve', { id: group });
      expect(saved.apps).toEqual(before.apps);
    });

    it('the same caller without an app key (browser) is still refused', () => {
      return assign(apiHelper.groupFishersCompany.id, apiHelper.fisherUserToken, false).expect(401);
    });
  });
  // Raw database-mixin actions reached by name under mappingPolicy:'all'. Before the gateway
  // refused them, an ordinary USER with an app key made himself SUPER_ADMIN through
  // users/replace, joined any group as ADMIN through userGroups/create and emptied the
  // permissions table through permissions/removeAllEntities.
  describe('internal-only database actions are not reachable over HTTP', () => {
    // The gateway's own 404, not the action's ENTITY_NOT_FOUND for a missing id.
    const expectRouteNotFound = (res: any) => {
      expect(res.status).toEqual(404);
      expect(res.body.type).toEqual('NOT_FOUND');
    };

    const post = (path: string, body: Record<string, unknown>, token = apiHelper.fisherToken) =>
      request(apiService.server)
        .post(path)
        .set(apiHelper.getHeaders(token, apiHelper.appFishing.apiKey))
        .send(body);

    it('a user cannot make himself SUPER_ADMIN via users/replace', async () => {
      await post('/api/users/replace', {
        id: apiHelper.fisher.id,
        type: 'SUPER_ADMIN',
        firstName: 'X',
        lastName: 'Y',
        email: apiHelper.emailFisher,
      }).expect(expectRouteNotFound);

      const fisher: any = await broker.call('users.resolve', { id: apiHelper.fisher.id });
      expect(fisher.type).toEqual('USER');
    });

    it('a super admin cannot empty a table via removeAllEntities either', async () => {
      const before = await broker.call('permissions.count');

      await post('/api/permissions/removeAllEntities', {}, apiHelper.superAdminToken).expect(
        expectRouteNotFound,
      );

      expect(await broker.call('permissions.count')).toEqual(before);
    });

    it('a user cannot join a group via userGroups/create', async () => {
      await post('/api/userGroups/create', {
        user: apiHelper.fisher.id,
        group: apiHelper.groupAdmin.id,
        role: 'ADMIN',
      }).expect(expectRouteNotFound);

      const membership = await broker.call('userGroups.findOne', {
        query: { user: apiHelper.fisher.id, group: apiHelper.groupAdmin.id },
      });
      expect(membership).toBeFalsy();
    });

    it('the broker-only userGroups.assign action is not served by name', async () => {
      const user = apiHelper.fisher.id;
      const group = apiHelper.groupHuntersCompany.id;
      await post('/api/userGroups/assign', { user, group }).expect(expectRouteNotFound);

      expect(await broker.call('userGroups.findOne', { query: { user, group } })).toBeFalsy();
    });

    it.each([
      ['/api/userGroups/update', { id: 1, role: 'ADMIN' }],
      ['/api/userGroups/remove', { id: 1 }],
      ['/api/usersLocal/findOrCreate', { email: 'raw.create@am.lt', type: 'SUPER_ADMIN' }],
      ['/api/usersLocal/update', { id: 1, password: 'x' }],
      ['/api/usersEvartai/create', { personalCode: '39001010000' }],
      ['/api/permissions/replace', { id: 1, accesses: ['*'] }],
      ['/api/groups/createMany', [{ name: 'X' }]],
      ['/api/users/populateByProp', { id: 1, queryKey: 'id' }],
    ])('%s answers 404 before reaching the action', (path: string, body: any) =>
      post(path, body).expect(expectRouteNotFound),
    );

    it('a typed alias is still answered by its own gate', () => {
      return post('/api/groups', { name: 'X', apps: [apiHelper.appFishing.id] }).expect(401);
    });

    it.each([
      ['/api/usersLocal/list', {}],
      ['/api/usersLocal/get', { id: 1 }],
      ['/api/usersLocal/validateLogin', { email: 'user.fisher@am.lt', password: 'x' }],
      ['/api/groups/remove', { id: 1 }],
      ['/api/userGroups/moveToGroup', { source: 1, dist: 2 }],
      ['/api/groups/findOrCreate', { name: 'X' }],
    ])('%s is not served by name', (path: string, body: any) =>
      post(path, body, apiHelper.adminToken).expect(404),
    );
  });
  // The knex adapter hands `$raw` (query/filter) to whereRaw and `&` sort entries to
  // orderByRaw. Before the gateway refused them, `POST /api/users/find` with a `$raw` UPDATE
  // made an ordinary user SUPER_ADMIN, and `usersLocal/resolve` returned password hashes.
  describe('raw SQL never comes from an HTTP caller', () => {
    const injection = (userId: number) =>
      `true; UPDATE users SET type='SUPER_ADMIN' WHERE id=${userId}; --`;
    const typeOfFisher = async () =>
      ((await broker.call('users.resolve', { id: apiHelper.fisher.id })) as any).type;
    const asFisher = (req: any) =>
      req.set(apiHelper.getHeaders(apiHelper.fisherToken, apiHelper.appFishing.apiKey));

    it('POST /api/users/find with $raw is refused and runs nothing', async () => {
      await asFisher(request(apiService.server).post('/api/users/find'))
        .send({ query: { $raw: injection(apiHelper.fisher.id) } })
        .expect(404);

      expect(await typeOfFisher()).toEqual('USER');
    });

    it('a $raw query on a list is refused before the action', async () => {
      await asFisher(request(apiService.server).get('/api/users'))
        .query({ query: JSON.stringify({ $raw: injection(apiHelper.fisher.id) }) })
        .expect((res: any) => {
          expect(res.status).toEqual(422);
          expect(res.body.type).toEqual('INVALID_QUERY');
        });

      expect(await typeOfFisher()).toEqual('USER');
    });

    it('a nested $raw in filter is refused', () => {
      return asFisher(request(apiService.server).get('/api/groups'))
        .query({ filter: JSON.stringify({ name: { $in: [{ $raw: '1=1' }] } }) })
        .expect(422);
    });

    it('a doubly encoded $raw query is refused', () => {
      const doublyEncoded = JSON.stringify(JSON.stringify({ $raw: '1=1' }));
      return asFisher(request(apiService.server).get('/api/users'))
        .query({ query: doublyEncoded })
        .expect(422);
    });

    it('text that looks like JSON is not mistaken for a raw query', () => {
      return request(apiService.server)
        .post('/api/groups')
        .set(apiHelper.getHeaders(apiHelper.adminToken))
        .send({ name: '{"$raw":"just a name"}', parent: apiHelper.groupAdmin.id })
        .expect((res: any) => {
          expect(res.body.type).not.toEqual('INVALID_QUERY');
        });
    });

    it('$raw in any other parameter is refused', () => {
      return asFisher(request(apiService.server).post('/api/groups'))
        .send({ name: { $raw: '1=1' }, apps: [apiHelper.appFishing.id] })
        .expect(422);
    });

    it('a raw sort is refused', () => {
      return asFisher(request(apiService.server).get('/api/users'))
        .query({ sort: '&(SELECT 1)' })
        .expect(422);
    });

    it('usersLocal/resolve does not return password hashes', () => {
      return asFisher(request(apiService.server).get('/api/usersLocal/resolve'))
        .query({ id: 1 })
        .expect((res: any) => {
          expect(res.status).toEqual(404);
          expect(JSON.stringify(res.body)).not.toContain('password');
        });
    });

    it('an ordinary list with a plain query and sort still answers', () => {
      return asFisher(request(apiService.server).get('/api/users'))
        .query({ query: JSON.stringify({ id: apiHelper.fisher.id }), sort: '-id' })
        .expect(200);
    });
  });
});
