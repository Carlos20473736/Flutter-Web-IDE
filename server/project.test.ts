import { describe, expect, it } from "vitest";
import { appRouter } from "./routers";
import type { TrpcContext } from "./_core/context";

function createContext(): { ctx: TrpcContext } {
  const ctx: TrpcContext = {
    user: null,
    req: {
      protocol: "https",
      headers: {},
    } as TrpcContext["req"],
    res: {
      clearCookie: () => {},
    } as TrpcContext["res"],
  };
  return { ctx };
}

describe("project router (no auth)", () => {
  it("project.list returns array without authentication", async () => {
    const { ctx } = createContext();
    const caller = appRouter.createCaller(ctx);
    const result = await caller.project.list();
    expect(Array.isArray(result)).toBe(true);
  });

  it("project.get returns null for non-existent project", async () => {
    const { ctx } = createContext();
    const caller = appRouter.createCaller(ctx);
    const result = await caller.project.get({ id: 99999 });
    expect(result).toBeNull();
  });

  it("project.getLogs returns array without authentication", async () => {
    const { ctx } = createContext();
    const caller = appRouter.createCaller(ctx);
    const result = await caller.project.getLogs({ projectId: 99999 });
    expect(Array.isArray(result)).toBe(true);
  });

  it("project.getFiles returns array without authentication", async () => {
    const { ctx } = createContext();
    const caller = appRouter.createCaller(ctx);
    const result = await caller.project.getFiles({ projectId: 99999 });
    expect(Array.isArray(result)).toBe(true);
  });

  it("project.delete returns success false for non-existent project", async () => {
    const { ctx } = createContext();
    const caller = appRouter.createCaller(ctx);
    const result = await caller.project.delete({ id: 99999 });
    expect(result).toEqual({ success: false });
  });

  it("project.saveFile returns success false for non-existent project", async () => {
    const { ctx } = createContext();
    const caller = appRouter.createCaller(ctx);
    const result = await caller.project.saveFile({
      projectId: 99999,
      filePath: "test.dart",
      content: "void main() {}",
    });
    expect(result).toEqual({ success: false });
  });

  it("auth.me returns null for unauthenticated user", async () => {
    const { ctx } = createContext();
    const caller = appRouter.createCaller(ctx);
    const result = await caller.auth.me();
    expect(result).toBeNull();
  });
});
