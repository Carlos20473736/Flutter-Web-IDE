import { COOKIE_NAME } from "@shared/const";
import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, protectedProcedure, router } from "./_core/trpc";
import { z } from "zod";
import {
  createProject,
  getProjectById,
  getProjectsByUserId,
  updateProjectStatus,
  deleteProject,
  getBuildLogs,
} from "./db";
import {
  runBuildPipeline,
  getFileTree,
  readProjectFile,
  writeProjectFile,
  getProjectDir,
} from "./buildPipeline";

export const appRouter = router({
  system: systemRouter,
  auth: router({
    me: publicProcedure.query((opts) => opts.ctx.user),
    logout: publicProcedure.mutation(({ ctx }) => {
      const cookieOptions = getSessionCookieOptions(ctx.req);
      ctx.res.clearCookie(COOKIE_NAME, { ...cookieOptions, maxAge: -1 });
      return { success: true } as const;
    }),
  }),

  project: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      return getProjectsByUserId(ctx.user.id);
    }),

    get: protectedProcedure
      .input(z.object({ id: z.number() }))
      .query(async ({ input, ctx }) => {
        const project = await getProjectById(input.id);
        if (!project || project.userId !== ctx.user.id) return null;
        return project;
      }),

    getLogs: protectedProcedure
      .input(z.object({ projectId: z.number() }))
      .query(async ({ input, ctx }) => {
        const project = await getProjectById(input.projectId);
        if (!project || project.userId !== ctx.user.id) return [];
        return getBuildLogs(input.projectId);
      }),

    getFiles: protectedProcedure
      .input(z.object({ projectId: z.number() }))
      .query(async ({ input, ctx }) => {
        const project = await getProjectById(input.projectId);
        if (!project || project.userId !== ctx.user.id) return [];
        const projectDir = project.localPath || getProjectDir(input.projectId);
        return getFileTree(projectDir);
      }),

    readFile: protectedProcedure
      .input(z.object({ projectId: z.number(), filePath: z.string() }))
      .query(async ({ input, ctx }) => {
        const project = await getProjectById(input.projectId);
        if (!project || project.userId !== ctx.user.id) return null;
        const projectDir = project.localPath || getProjectDir(input.projectId);
        return readProjectFile(projectDir, input.filePath);
      }),

    saveFile: protectedProcedure
      .input(z.object({ projectId: z.number(), filePath: z.string(), content: z.string() }))
      .mutation(async ({ input, ctx }) => {
        const project = await getProjectById(input.projectId);
        if (!project || project.userId !== ctx.user.id) return { success: false };
        const projectDir = project.localPath || getProjectDir(input.projectId);
        const ok = writeProjectFile(projectDir, input.filePath, input.content);
        return { success: ok };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.number() }))
      .mutation(async ({ input, ctx }) => {
        const project = await getProjectById(input.id);
        if (!project || project.userId !== ctx.user.id) return { success: false };
        await deleteProject(input.id);
        return { success: true };
      }),

    rebuild: protectedProcedure
      .input(z.object({ projectId: z.number(), buildType: z.enum(["web", "apk"]) }))
      .mutation(async ({ input, ctx }) => {
        const project = await getProjectById(input.projectId);
        if (!project || project.userId !== ctx.user.id) return { success: false };
        if (!project.localPath) return { success: false };
        // Reset status and rebuild
        await updateProjectStatus(input.projectId, "building");
        // Run build in background
        runBuildPipeline(input.projectId, "", input.buildType).catch(() => {});
        return { success: true };
      }),
  }),
});

export type AppRouter = typeof appRouter;
