import z from "zod";
import { createTRPCRouter, superAdminProcedure } from "~/server/api/trpc";
import { sessionsService } from "./sessions.service";

export const adminSessionsRouter = createTRPCRouter({
  stats: superAdminProcedure.query(() => sessionsService.stats()),

  resetLogins: superAdminProcedure
    .input(
      z.object({
        userSessions: z.boolean(),
        adminSessions: z.boolean(),
        devices: z.boolean(),
      }),
    )
    .mutation(({ input }) => sessionsService.resetLogins(input)),
});
