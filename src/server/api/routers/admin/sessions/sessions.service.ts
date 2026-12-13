import { TRPCError } from "@trpc/server";
import { count } from "drizzle-orm";
import { db } from "~/server/db";
import { adminSession, device, session } from "~/server/db/schema";
import { redisService } from "~/server/services/redis.service";

export type ResetLoginsInput = {
  /** Sign every student out. Their device lock stays, so they can only sign back in on the same device. */
  userSessions: boolean;
  /** Sign every admin out, including the one running the reset. */
  adminSessions: boolean;
  /** Forget every student's registered device, so their next sign-in can come from any device. */
  devices: boolean;
};

export const sessionsService = {
  async stats() {
    const [[users], [admins], [devices]] = await Promise.all([
      db.select({ n: count() }).from(session),
      db.select({ n: count() }).from(adminSession),
      db.select({ n: count() }).from(device),
    ]);
    return {
      userSessions: users?.n ?? 0,
      adminSessions: admins?.n ?? 0,
      devices: devices?.n ?? 0,
    };
  },

  async resetLogins(input: ResetLoginsInput) {
    if (!input.userSessions && !input.adminSessions && !input.devices) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Pick at least one thing to reset.",
      });
    }

    const out = await db.transaction(async (tx) => {
      const users = input.userSessions
        ? await tx
            .delete(session)
            .returning({ token: session.token, userId: session.userId })
        : [];
      const admins = input.adminSessions
        ? await tx.delete(adminSession).returning({ token: adminSession.token })
        : [];
      const devices = input.devices
        ? await tx.delete(device).returning({ id: device.id })
        : [];
      return { users, admins, devices };
    });

    // Sessions are also cached in Redis (Better Auth secondary storage for
    // students, our own cache for admins). Clear those too, or a signed-out
    // session would keep working until its cache entry expires.
    const keys = [
      ...out.users.map((s) => s.token),
      ...new Set(out.users.map((s) => `active-sessions-${s.userId}`)),
      ...out.admins.map((s) => `admin_session:${s.token}`),
    ];
    if (keys.length) await redisService.delMany(keys);

    return {
      userSessions: out.users.length,
      adminSessions: out.admins.length,
      devices: out.devices.length,
    };
  },
};
