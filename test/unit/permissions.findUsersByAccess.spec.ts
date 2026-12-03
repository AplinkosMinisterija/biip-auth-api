import { Context, ServiceBroker, ServiceSchema } from 'moleculer';
import { AppType, UsersAppAccesses } from '../../services/apps.service';
import PermissionsService, { PermissionRole } from '../../services/permissions.service';
import { UserType } from '../../services/users.service';

jest.mock('../../mixins/database.mixin', () => () => ({}));

describe('permissions.findUsersByAccess', () => {
  const broker = new ServiceBroker({ logger: false });
  const app = { id: 10, type: 'FISHING' };
  const access = 'TEST_ACCESS';
  const regional = 1;
  const unassigned = 2;
  const manager = 3;
  const wildcard = 4;
  const superAdmin = 5;
  const otherAppHolder = 6;
  const nationalHolders = [manager, wildcard, superAdmin];
  const allHolders = [regional, unassigned, ...nationalHolders];

  const findPermissions = jest.fn(() => [{ app: app.id, group: 7, role: PermissionRole.ADMIN }]);
  const findGroupUsers = jest.fn(() => [...allHolders, otherAppHolder].map(String));
  const findAppUsers = jest.fn((ctx: Context<{ app: number; users: number[] }>) => {
    return ctx.params.users.filter((id) => id !== otherAppHolder);
  });
  const permissions = PermissionsService.prototype as ServiceSchema;

  beforeAll(async () => {
    broker.createService({
      name: 'permissions',
      actions: {
        findUsersByAccess: permissions.actions.findUsersByAccess,
        getUserMunicipalities: permissions.actions.getUserMunicipalities,
        find: findPermissions,
        listMunicipalities: () => ({ rows: [{ id: 101 }, { id: 102 }] }),
      },
      methods: { getUserGroups: permissions.methods.getUserGroups },
    });
    broker.createService({
      name: 'apps',
      actions: { getUsersApp: () => ({ type: AppType.USERS }) },
    });
    broker.createService({
      name: 'userGroups',
      actions: {
        usersIdsInGroupRecursively: findGroupUsers,
        find: (ctx: Context<{ query: { user: number } }>) =>
          ctx.params.query.user === regional
            ? [{ groupWithParents: { permissions: [{ municipalities: [101] }] } }]
            : [],
      },
    });
    broker.createService({
      name: 'inheritedUserApps',
      actions: { getUserIdsByApp: findAppUsers },
    });
    broker.createService({
      name: 'users',
      actions: {
        resolve(ctx: Context<{ id: number }>) {
          const { id } = ctx.params;
          const accesses =
            {
              [manager]: [UsersAppAccesses.MANAGE_MUNICIPALITIES],
              [wildcard]: ['*'],
            }[id] || [];
          return {
            id,
            type: id === superAdmin ? UserType.SUPER_ADMIN : UserType.USER,
            permissions: { [AppType.USERS]: { accesses } },
          };
        },
        find(ctx: Context<{ query: { id: { $in: number[] } }; populate: string }>) {
          expect(ctx.params.populate).toBe('municipalities');
          return Promise.all(
            ctx.params.query.id.$in.map(async (id) => ({
              id,
              municipalities: await ctx.call('permissions.getUserMunicipalities', { id }),
            })),
          );
        },
      },
    });
    await broker.start();
  });

  beforeEach(() => jest.clearAllMocks());
  afterAll(() => broker.stop());

  const findUsers = (params: object) =>
    broker.call<{ rows: { id: number }[]; total: number }, object>(
      'permissions.findUsersByAccess',
      { access, ...params },
      { meta: { app } },
    );

  it.each([
    ['omitted', {}, allHolders],
    ['omitted from data', { data: {} }, allHolders],
    ['top-level number', { municipality: 101 }, [regional, ...nationalHolders]],
    ['top-level numeric string', { municipality: '102' }, nationalHolders],
    ['nested number', { data: { municipality: 101 } }, [regional, ...nationalHolders]],
    ['nested numeric string', { data: { municipality: '102' } }, nationalHolders],
    ['outside the catalogue', { data: { municipality: '999' } }, []],
    ['both shapes', { municipality: '102', data: { municipality: '101' } }, nationalHolders],
    [
      'legacy zero with nested value',
      { municipality: '0', data: { municipality: '101' } },
      allHolders,
    ],
  ])('filters holders with municipality %s', async (_label, params, ids) => {
    const result = await findUsers(params);
    expect(result.rows.map((row) => row.id)).toEqual(ids);
    expect(result.total).toBe(ids.length);
  });

  it.each([
    { municipality: 'invalid' },
    { data: { municipality: 'invalid' } },
    { municipality: '101', data: { municipality: 'invalid' } },
  ])('rejects invalid municipality input %j before querying', async (params) => {
    await expect(findUsers(params)).rejects.toMatchObject({ type: 'VALIDATION_ERROR' });
    expect(findPermissions).not.toHaveBeenCalled();
  });

  it('scopes permissions and group holders before applying the municipality filter', async () => {
    await findUsers({ data: { municipality: '101' } });

    expect(findPermissions).toHaveBeenCalledWith(
      expect.objectContaining({ params: { query: expect.objectContaining({ app: app.id }) } }),
    );
    expect(findGroupUsers).toHaveBeenCalledWith(
      expect.objectContaining({ params: { id: 7, role: PermissionRole.ADMIN } }),
    );
    expect(findAppUsers).toHaveBeenCalledWith(
      expect.objectContaining({ params: { app: app.id, users: [...allHolders, otherAppHolder] } }),
    );
  });
});
