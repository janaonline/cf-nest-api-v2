import { Permission, Scope, UserRole } from './enum/roles-xvi-fc.enum';
import { getEffectivePermissions } from './permissions.map';
import { parseUserRole } from './roles-xvi-fc.helper';

const DECIDE_PERMISSIONS = [
  Permission.APPROVE_STATE_SUBMISSIONS_PMU,
  Permission.APPROVE_STATE_SUBMISSIONS,
  Permission.REVIEW_STATE_SUBMISSIONS,
  Permission.APPROVE_ULB_SUBMISSIONS,
  Permission.REVIEW_ULB_SUBMISSIONS,
  Permission.FINAL_SUBMIT_TO_DOE,
  Permission.FINAL_SUBMIT_TO_MOHUA,
  Permission.EDIT_STATE_FORMS,
  Permission.UPLOAD_DOCUMENTS,
  Permission.UPLOAD_STATE_LEVEL_DOCUMENTS,
];

describe('XVI-FC permission tables', () => {
  describe('MoHUA', () => {
    it('lets only the viewer write announcements, and gives it no review action with that', () => {
      const viewer = getEffectivePermissions({ role: UserRole.MoHUA, xviFcSubrole: 'viewer' });
      expect(viewer).toContain(Permission.WRITE_ANNOUNCEMENTS);
      for (const decide of DECIDE_PERMISSIONS) expect(viewer).not.toContain(decide);
      for (const sub of ['admin', 'reviewer']) {
        expect(getEffectivePermissions({ role: UserRole.MoHUA, xviFcSubrole: sub })).not.toContain(
          Permission.WRITE_ANNOUNCEMENTS,
        );
      }
    });
  });

  describe('DoE (read-only copy of the MoHUA dashboard)', () => {
    it.each(['admin', 'reviewer', 'viewer'])('%s holds no approve, review-and-decide or write permission', (sub) => {
      const perms = getEffectivePermissions({ role: UserRole.DOE, xviFcSubrole: sub });
      for (const decide of DECIDE_PERMISSIONS) expect(perms).not.toContain(decide);
    });

    it.each(['admin', 'reviewer', 'viewer'])('%s can open the dashboard and the read-only form screens', (sub) => {
      const perms = getEffectivePermissions({ role: UserRole.DOE, xviFcSubrole: sub });
      expect(perms).toEqual(
        expect.arrayContaining([
          Permission.VIEW_STATUS_REPORTS,
          Permission.VIEW_DASHBOARDS,
          Permission.REVIEW_STATE_SUBMISSIONS_PMU,
        ]),
      );
    });

    it('lets only the admin (Submitter) manage the DoE team', () => {
      expect(getEffectivePermissions({ role: UserRole.DOE, xviFcSubrole: 'admin' })).toContain(Permission.MANAGE_USERS);
      expect(getEffectivePermissions({ role: UserRole.DOE, xviFcSubrole: 'reviewer' })).not.toContain(
        Permission.MANAGE_USERS,
      );
    });

    it('defaults to viewer when the subrole is unset, and resolves to the DOE scope', () => {
      expect(getEffectivePermissions({ role: UserRole.DOE })).not.toContain(Permission.MANAGE_USERS);
      expect(parseUserRole(UserRole.DOE, 'admin')?.scope).toBe(Scope.DOE);
    });
  });

  describe('PMU', () => {
    it('lets the viewer open state forms (read gate) but never approve them', () => {
      const perms = getEffectivePermissions({ role: UserRole.PMU, xviFcSubrole: 'viewer' });
      expect(perms).toContain(Permission.REVIEW_STATE_SUBMISSIONS_PMU);
      expect(perms).not.toContain(Permission.APPROVE_STATE_SUBMISSIONS_PMU);
    });

    it('lets the admin and the reviewer approve or return state submissions, but not the viewer', () => {
      for (const sub of ['admin', 'reviewer']) {
        expect(getEffectivePermissions({ role: UserRole.PMU, xviFcSubrole: sub })).toContain(
          Permission.APPROVE_STATE_SUBMISSIONS_PMU,
        );
      }
      expect(getEffectivePermissions({ role: UserRole.PMU, xviFcSubrole: 'viewer' })).not.toContain(
        Permission.APPROVE_STATE_SUBMISSIONS_PMU,
      );
    });

    it('lets only the admin manage the PMU team', () => {
      expect(getEffectivePermissions({ role: UserRole.PMU, xviFcSubrole: 'admin' })).toContain(Permission.MANAGE_USERS);
      expect(getEffectivePermissions({ role: UserRole.PMU, xviFcSubrole: 'reviewer' })).not.toContain(
        Permission.MANAGE_USERS,
      );
    });
  });
});
