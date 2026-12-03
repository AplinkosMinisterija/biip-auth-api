'use strict';

import moleculer, { Context } from 'moleculer';
import { Action, Service } from 'moleculer-decorators';

import { AppAuthMeta, UserAuthMeta } from './api.service';
import DbConnection from '../mixins/database.mixin';
import {
  COMMON_FIELDS,
  COMMON_DEFAULT_SCOPES,
  COMMON_SCOPES,
  BaseModelInterface,
  EndpointType,
  throwNotFoundError,
} from '../types';
import { User, UserType } from './users.service';
import { Group } from './groups.service';
import { Permission } from './permissions.service';

export enum UserGroupRole {
  USER = 'USER',
  ADMIN = 'ADMIN',
}

export interface UserGroup extends BaseModelInterface {
  user: number | User;
  group: number | Group;
  role: string;
  groupWithApps?: Group;
  groupWithParents?: Group;
  permissions?: Permission[];
}

interface AssignParams {
  user: number;
  group: number;
  role: UserGroupRole;
}

const ASSIGN_PARAMS = {
  user: { type: 'number', convert: true },
  group: { type: 'number', convert: true },
  role: {
    type: 'string',
    optional: true,
    enum: Object.values(UserGroupRole),
    default: UserGroupRole.USER,
  },
};

@Service({
  name: 'userGroups',

  mixins: [
    DbConnection({
      collection: 'userGroups',
      rest: false,
    }),
  ],

  settings: {
    fields: {
      id: {
        type: 'number',
        columnType: 'integer',
        primaryKey: true,
        secure: true,
      },

      user: {
        type: 'number',
        columnType: 'integer',
        required: true,
        immutable: true,
        populate: 'users.resolve',
        columnName: 'userId',
      },

      group: {
        type: 'number',
        columnType: 'integer',
        required: true,
        immutable: true,
        populate: 'groups.resolve',
        columnName: 'groupId',
      },

      groupWithParents: {
        type: 'array',
        virtual: true,
        items: { type: 'object' },
        populate(ctx: any, _values: any, items: any[]) {
          return Promise.all(
            items.map(async (item: any) => {
              return await ctx.call('groups.getGroupWithParents', {
                id: item.groupId,
                populate: ['apps', 'permissions'],
              });
            }),
          );
        },
      },

      groupWithApps: {
        type: 'array',
        virtual: true,
        items: { type: 'object' },
        populate(ctx: any, _values: any, items: any[]) {
          return Promise.all(
            items.map(async (item: any) => {
              return await ctx.call('groups.resolve', {
                id: item.groupId,
                populate: ['inheritedAppsIds'],
              });
            }),
          );
        },
      },

      permissions: {
        type: 'array',
        items: { type: 'object' },
        virtual: true,
        populate(ctx: any, _values: any, items: any[]) {
          return Promise.all(
            items.map(async (item: any) => {
              return ctx.call('permissions.find', {
                query: {
                  user: item.userId,
                  group: item.groupId,
                },
              });
            }),
          );
        },
      },

      role: {
        type: 'enum',
        values: Object.values(UserGroupRole),
        default: UserGroupRole.USER,
      },

      ...COMMON_FIELDS,
    },

    // indexes: [{ fields: 'userId' }, { fields: 'groupId' }],

    scopes: {
      ...COMMON_SCOPES,
    },

    defaultScopes: [...COMMON_DEFAULT_SCOPES],
  },

  actions: {},

  events: {
    async 'groups.removed'(ctx: Context<{ data: { id: number } }, UserAuthMeta>) {
      const { id: groupId } = ctx.params.data;
      this.removeEntities(ctx, { query: { group: groupId } }, { meta: ctx.meta });
    },
    async 'users.removed'(ctx: Context<{ data: { id: number } }, UserAuthMeta>) {
      const { id: userId } = ctx.params.data;
      this.removeEntities(ctx, { query: { user: userId } }, { meta: ctx.meta });
    },
    async 'users.removedFromApp'(ctx: Context<{ data: { id: number } }, UserAuthMeta>) {
      const { id: userId } = ctx.params.data;
      this.removeEntities(ctx, { query: { user: userId } }, { meta: ctx.meta });
    },
  },
})
export default class UserGroupsService extends moleculer.Service {
  @Action({
    params: {
      id: {
        type: 'number',
        convert: true,
      },
    },
  })
  async usersIdsInGroupRecursively(
    ctx: Context<{ id: number; role?: UserGroupRole }, AppAuthMeta & UserAuthMeta>,
  ) {
    const { id, role } = ctx.params;
    const groupsIds: Array<any> = await ctx.call('groups.getGroupChildrenIds', {
      id,
    });

    const query: any = {
      group: {
        $in: [...groupsIds, id],
      },
    };

    if (ctx.meta?.user?.id && ctx.meta?.app?.id) {
      const usersIds = await ctx.call('permissions.getVisibleUsersIds', {
        edit: false,
      });
      query.user = {
        $in: usersIds,
      };
    }

    const userGroups: Array<UserGroup> = await ctx.call('userGroups.find', {
      query,
    });

    const groupsByUserId = userGroups
      .filter((item: UserGroup) => {
        if (!role) return true;
        if (item.group == id) return item.role == role;
        return role === UserGroupRole.USER;
      })
      .reduce((acc: any, item: UserGroup) => {
        acc[`${item.user}`] = acc[`${item.user}`] || [];
        acc[`${item.user}`].push(item.group);
        return acc;
      }, {});

    return Object.keys(groupsByUserId);
  }

  @Action({
    params: {
      id: {
        type: 'number',
        convert: true,
      },
    },
  })
  async getPublicUsersInGroup(ctx: Context<{ id: number }, AppAuthMeta>) {
    const { id } = ctx.params;
    const group: Group = await ctx.call('groups.resolve', { id });
    if (!group) {
      throwNotFoundError('Group not found');
    }
    const usersIds: any = await ctx.call('userGroups.usersIdsInGroupRecursively', { id });

    const users: Array<User> = await ctx.call('users.resolve', {
      id: usersIds,
      fields: ['fullName'],
    });

    return {
      rows: users.map((i) => i.fullName),
      total: users.length,
    };
  }

  @Action({
    params: {
      id: {
        type: 'number',
        convert: true,
      },
    },
  })
  async usersCountInGroup(ctx: Context<{ id: number }, AppAuthMeta & UserAuthMeta>) {
    const usersIds: any = await ctx.call('userGroups.usersIdsInGroupRecursively', {
      id: ctx.params.id,
    });

    return usersIds?.length || 0;
  }

  @Action({
    types: [EndpointType.ADMIN, EndpointType.SUPER_ADMIN],
    params: {
      source: {
        type: 'number',
        convert: true,
      },
      dist: {
        type: 'number',
        convert: true,
      },
    },
  })
  async moveToGroup(ctx: Context<{ source: number; dist: number }, AppAuthMeta & UserAuthMeta>) {
    return this.updateEntities(
      ctx,
      {
        query: {
          group: ctx.params.source,
        },
        changes: {
          group: ctx.params.dist,
        },
      },
      {
        permissive: true,
      },
    );
  }

  @Action({
    rest: {
      method: 'POST',
      path: '/assign',
      basePath: '/users/:user/groups/:group',
    },
    types: [EndpointType.ADMIN, EndpointType.SUPER_ADMIN, EndpointType.APP],
    params: ASSIGN_PARAMS,
  })
  async assignFromApi(ctx: Context<AssignParams, AppAuthMeta & UserAuthMeta>) {
    const { group } = ctx.params;
    const { app, user } = ctx.meta;
    // The unpopulated apps field is the group's direct app list. Inherited
    // app access and permission rows can grant access without delegation.
    const targetGroup: { apps?: Array<number | string> } = await ctx.call('groups.resolve', {
      id: group,
      fields: ['id', 'apps'],
    });

    if (!targetGroup) {
      throwNotFoundError('Group not found');
    }

    const isAdmin = user.type === UserType.ADMIN || user.type === UserType.SUPER_ADMIN;
    if (!isAdmin && !targetGroup.apps?.some((id) => Number(id) === app.id)) {
      throw new moleculer.Errors.MoleculerClientError(
        `App is not authorized to modify membership of group '${group}'.`,
        403,
        'AUTH_UNAUTHORIZED_GROUP',
      );
    }

    return ctx.call('userGroups.assign', ctx.params);
  }

  @Action({
    // Login and users.assignNewGroupsToUser call this action with their own policies.
    visibility: 'public',
    params: ASSIGN_PARAMS,
  })
  async assign(ctx: Context<AssignParams>) {
    const { user, group, role } = ctx.params;

    const userGroup: UserGroup = await ctx.call('userGroups.findOne', {
      query: { user, group },
    });

    if (!userGroup || !userGroup.id) {
      return ctx.call('userGroups.create', {
        user,
        group,
        role,
      });
    }

    if (userGroup.role === role) return userGroup;

    return ctx.call('userGroups.update', {
      id: userGroup.id,
      role,
    });
  }

  @Action({
    rest: {
      method: 'POST',
      path: '/unassign',
      basePath: '/users/:user/groups/:group',
    },
    // AuthZ by group membership, not global UserType. External company
    // managers land in auth as UserType.USER (eVartai users default to USER), so
    // a blunt [ADMIN, SUPER_ADMIN] gate 401'd them: tenant apps could ADD a member
    // (via users.invite, which self-authorizes and assigns over an internal broker
    // call) but never REMOVE one — the app deleted its local row while the auth
    // membership lingered (desync). Mirror the usersEvartai.invite check. Dropping
    // the type gate is safe here: `unassign` has NO internal broker callers (only
    // the tenant apps' HTTP unassignFromGroup), so no login/invite flow is touched.
    params: {
      user: {
        type: 'number',
        convert: true,
      },
      group: {
        type: 'number',
        convert: true,
      },
    },
  })
  async unassign(ctx: Context<{ user: number; group: number }, AppAuthMeta & UserAuthMeta>) {
    const { user, group } = ctx.params;
    const { meta } = ctx;

    // Membership (any role), NOT group-ADMIN — same contract as the
    // usersEvartai.invite guard. Tenant apps map their manager roles (e.g.
    // zvejyba USER_ADMIN) to auth group-USER — auth's two-role group model
    // cannot express them — and each app authorizes who may manage members
    // before calling. Requiring group-ADMIN here 403'd the removal cascade for
    // those managers (local row deleted, auth membership lingered, the removed
    // member got re-provisioned on next login). The cross-company boundary
    // stays: a caller can never touch a group outside their membership tree.
    const visibleGroupIds: any[] = await ctx.call('permissions.getVisibleGroupsIds', {}, { meta });
    if (!visibleGroupIds?.map(Number).includes(Number(group))) {
      throw new moleculer.Errors.MoleculerClientError(
        `Not authorized to modify membership of group '${group}'.`,
        403,
        'AUTH_UNAUTHORIZED_GROUP',
      );
    }

    const userGroup: UserGroup = await ctx.call('userGroups.findOne', {
      query: { user, group },
    });

    if (userGroup && userGroup.id) {
      await ctx.call('userGroups.remove', { id: userGroup.id });
    }

    return { success: true };
  }
}
