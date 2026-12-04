import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  register: vi.fn(),
  realpath: vi.fn(),
  inode: 1,
  writable: false,
  links: 1,
}));
vi.mock("node:module", async (original) => ({
  ...(await original()),
  registerHooks: fake.register,
}));
vi.mock("node:fs", () => ({
  default: {
    realpathSync: fake.realpath,
    lstatSync: (file) => ({
      isDirectory: () => file === "/closure/web",
      isFile: () => file !== "/closure/web",
      mode: fake.writable ? 0o644 : 0o444,
      nlink: fake.links,
      dev: 1,
      ino: fake.inode,
      size: 20,
      mtimeMs: 1,
      ctimeMs: 1,
    }),
  },
}));
import { installRoleImportBoundary } from "./role-imports.mjs";
beforeEach(() => {
  fake.register.mockReset();
  fake.realpath.mockReset();
  fake.realpath.mockImplementation((file) => file);
  fake.inode = 1;
  fake.writable = false;
  fake.links = 1;
  fake.register.mockReturnValue({ deregister: vi.fn() });
});
function hooks() {
  installRoleImportBoundary(["/closure/web"]);
  return fake.register.mock.calls[0][0];
}
it("registers synchronous resolve and load checks without installing a real loader in this source fixture", () => {
  const boundary = hooks(),
    next = vi.fn(() => ({ url: "file:///closure/web/entry.js" }));
  expect(
    boundary.resolve(
      "./entry.js",
      { parentURL: "file:///closure/web/bootstrap.mjs" },
      next,
    ),
  ).toEqual({ url: "file:///closure/web/entry.js" });
  const load = vi.fn(() => ({
    format: "module",
    source: "approved source fixture",
  }));
  expect(boundary.load("file:///closure/web/entry.js", {}, load)).toEqual({
    format: "module",
    source: "approved source fixture",
  });
  expect(fake.register).toHaveBeenCalledOnce();
});
it("keeps Node builtins available through the approved interpreter", () => {
  const boundary = hooks();
  expect(boundary.resolve("fs", {}, () => ({ url: "node:fs" }))).toEqual({
    url: "node:fs",
  });
  expect(boundary.load("node:fs", {}, () => ({ format: "builtin" }))).toEqual({
    format: "builtin",
  });
});
it.each([
  "file:///ambient/node_modules/dependency/index.js",
  "file:///closure/web-other/escape.js",
  "data:text/javascript,export default 1",
  "https://outside.invalid/module.js",
  "file:///closure/web/entry.js?other-instance",
])(
  "refuses module authority outside its exact original closure: %s",
  (address) => {
    const boundary = hooks(),
      load = vi.fn();
    expect(() =>
      boundary.resolve("dependency", {}, () => ({ url: address })),
    ).toThrow(/original role closure|exact approved file/i);
    expect(() => boundary.load(address, {}, load)).toThrow(
      /original role closure|exact approved file/i,
    );
    expect(load).not.toHaveBeenCalled();
  },
);
it("rechecks a late import after a component path becomes a symbolic link", () => {
  const boundary = hooks();
  boundary.resolve("./entry.js", {}, () => ({
    url: "file:///closure/web/entry.js",
  }));
  fake.realpath.mockImplementation((file) =>
    file === "/closure/web/late.js" ? "/ambient/late.js" : file,
  );
  expect(() =>
    boundary.load("file:///closure/web/late.js", {}, vi.fn()),
  ).toThrow(/linked modules/i);
});
it.each(["writable", "hard-link"])(
  "refuses an original artifact that becomes %s",
  (changed) => {
    const boundary = hooks();
    if (changed === "writable") fake.writable = true;
    else fake.links = 2;
    expect(() =>
      boundary.load("file:///closure/web/entry.js", {}, vi.fn()),
    ).toThrow(/immutable original artifact/i);
  },
);
it("refuses replacement during the synchronous module load", () => {
  const boundary = hooks();
  expect(() =>
    boundary.load("file:///closure/web/entry.js", {}, () => {
      fake.inode++;
      return { source: "changed" };
    }),
  ).toThrow(/changed while loading/i);
});
it("does not discover or install a boundary when original component directories are missing", () => {
  expect(() => installRoleImportBoundary([])).toThrow(
    /exact original role component directories/i,
  );
  expect(fake.register).not.toHaveBeenCalled();
});
