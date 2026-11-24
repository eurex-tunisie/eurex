import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Contract tests for manifest.xml.
 * These assert the properties the rest of the system depends on. The official
 * schema check runs separately via `npm run manifest:validate`.
 */
const manifest = readFileSync(join(__dirname, "..", "manifest.xml"), "utf8");

describe("manifest.xml core identity", () => {
  it("declares a task pane app with a GUID id", () => {
    expect(manifest).toContain('xsi:type="TaskPaneApp"');
    const id = manifest.match(/<Id>([^<]+)<\/Id>/)?.[1] ?? "";
    expect(id).toMatch(/^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/);
  });

  it("targets the Workbook host with ExcelApi 1.9+", () => {
    expect(manifest).toMatch(/<Host Name="Workbook"\/>/);
    expect(manifest).toMatch(/<Set Name="ExcelApi" MinVersion="1\.9"\/>/);
    expect(manifest).toMatch(/<Permissions>ReadWriteDocument<\/Permissions>/);
  });

  it("adds a custom ribbon tab named for the product", () => {
    expect(manifest).toMatch(/<CustomTab id="[^"]+">/);
    expect(manifest).toContain('id="R.Tab.Label" DefaultValue="AI Accounting Auditor"');
  });
});

describe("manifest.xml ribbon controls (spec B)", () => {
  const buttons = [...manifest.matchAll(/<Control xsi:type="Button" id="([^"]+)">([\s\S]*?)<\/Control>/g)];

  it("defines exactly 6 ribbon buttons", () => {
    expect(buttons).toHaveLength(6);
  });

  it("every button has a label, supertip and ShowTaskpane action", () => {
    for (const [, id, body] of buttons) {
      expect(body, `${id}: label`).toMatch(/<Label resid="[^"]+"\/>/);
      expect(body, `${id}: supertip`).toMatch(/<Supertip>/);
      expect(body, `${id}: action`).toMatch(/<Action xsi:type="ShowTaskpane">/);
      expect(body, `${id}: source`).toMatch(/<SourceLocation resid="[^"]+"\/>/);
    }
  });

  it("uses unique task pane ids so Excel can swap panes per button", () => {
    const paneIds = [...manifest.matchAll(/<TaskpaneId>([^<]+)<\/TaskpaneId>/g)].map((m) => m[1]);
    expect(paneIds).toHaveLength(6);
    expect(new Set(paneIds).size).toBe(6);
  });

  it("includes the six required labels", () => {
    for (const label of [
      "AI Assistant",
      "Audit Current Sheet",
      "Audit Entire Workbook",
      "Analyze Selected Cells",
      "Generate Audit Report",
      "AI Provider Settings",
    ]) {
      expect(manifest).toContain(`DefaultValue="${label}"`);
    }
  });
});

describe("manifest.xml resource integrity", () => {
  it("every resid reference resolves to a defined bt:String, bt:Url or bt:Image", () => {
    const refs = new Set([...manifest.matchAll(/resid="([^"]+)"/g)].map((m) => m[1]));
    const defs = new Set([
      ...[...manifest.matchAll(/<bt:String id="([^"]+)"/g)].map((m) => m[1]),
      ...[...manifest.matchAll(/<bt:Image id="([^"]+)"/g)].map((m) => m[1]),
      ...[...manifest.matchAll(/<bt:Url id="([^"]+)"/g)].map((m) => m[1]),
    ]);
    const missing = [...refs].filter((r) => !defs.has(r));
    expect(missing, `undefined resids: ${missing.join(", ")}`).toEqual([]);
  });

  it("defines no unreferenced resources (no dead manifest entries)", () => {
    const refs = new Set([...manifest.matchAll(/resid="([^"]+)"/g)].map((m) => m[1]));
    const defs = [
      ...[...manifest.matchAll(/<bt:String id="([^"]+)"/g)].map((m) => m[1]),
      ...[...manifest.matchAll(/<bt:Image id="([^"]+)"/g)].map((m) => m[1]),
      ...[...manifest.matchAll(/<bt:Url id="([^"]+)"/g)].map((m) => m[1]),
    ];
    const unused = defs.filter((d) => !refs.has(d));
    expect(unused, `unused resids: ${unused.join(", ")}`).toEqual([]);
  });

  it("declares icons 16/32/80 as resources and uses them on every group", () => {
    for (const size of [16, 32, 80]) {
      const id = `R.Icon.${size}`;
      expect(manifest, `resource for ${id}`).toContain(`<bt:Image id="${id}"`);
      expect(manifest, `usage of size ${size}`).toContain(`<bt:Image size="${size}" resid="${id}"/>`);
    }
    // every group must carry the full 16/32/80 icon set
    const groups = [...manifest.matchAll(/<Group id="[^"]+">([\s\S]*?)<\/Group>/g)];
    expect(groups.length).toBe(3);
    for (const [, body] of groups) {
      for (const size of [16, 32, 80]) {
        expect(body).toContain(`<bt:Image size="${size}" resid="R.Icon.${size}"/>`);
      }
    }
  });
});

describe("manifest.xml security constraints (spec H)", () => {
  it("serves all resources from HTTPS localhost during development", () => {
    const urls = [...manifest.matchAll(/DefaultValue="(https?:\/\/[^"]+)"/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);
    const bad = urls.filter((u) => !u.startsWith("https://localhost:3000/"));
    expect(bad, `non-localhost URLs: ${bad.join(", ")}`).toEqual([]);
  });

  it("contains no credential or cloud-token material", () => {
    for (const forbidden of ["Bearer ", "api_token", "CF_API", "Authorization:", "sk-", "cfutoken"]) {
      expect(manifest.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });

  it("never points at an http:// (non-TLS) resource", () => {
    expect(manifest).not.toMatch(/DefaultValue="http:\/\//);
  });
});
