import { describe, expect, it } from "vitest";
import { deriveSetupState } from "@/stores/authStore";
import type { User } from "@/types";

function makeUser(overrides: Partial<User> = {}): User {
    return {
        password_change_required: false,
        is_super_admin: false,
        organization_id: "org-1",
        assigned_branches: [],
        effective_permissions: {
            direct_role_permissions: [],
            inherited_permissions: [],
            effective_permissions: [],
            max_role_level: 0,
        },
        roles: [],
        ...overrides,
    } as unknown as User;
}

describe("deriveSetupState", () => {
    it("always routes a super admin to organization onboarding", () => {
        const withOrgAndBranch = makeUser({
            is_super_admin: true,
            organization_id: "platform-org",
            assigned_branches: ["branch-1"],
        });
        const withOrgNoBranch = makeUser({
            is_super_admin: true,
            organization_id: "platform-org",
            assigned_branches: [],
        });

        expect(deriveSetupState(withOrgAndBranch)).toBe("needs_onboard");
        expect(deriveSetupState(withOrgNoBranch)).toBe("needs_onboard");
    });

    it("forces a password change before onboarding", () => {
        expect(
            deriveSetupState(
                makeUser({ is_super_admin: true, password_change_required: true })
            )
        ).toBe("needs_pw_change");
    });

    it("marks a user with assigned branches as ready", () => {
        expect(deriveSetupState(makeUser({ assigned_branches: ["branch-1"] }))).toBe(
            "ready"
        );
    });

    it("marks an org manager without branches as ready", () => {
        expect(
            deriveSetupState(
                makeUser({
                    effective_permissions: {
                        direct_role_permissions: [],
                        inherited_permissions: [],
                        effective_permissions: ["manage_organization"],
                        max_role_level: 30,
                    },
                })
            )
        ).toBe("ready");
    });

    it("asks a branchless non-manager to add a branch", () => {
        expect(deriveSetupState(makeUser())).toBe("needs_branch");
    });
});
