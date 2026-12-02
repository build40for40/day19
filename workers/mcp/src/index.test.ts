import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

const call = (path: string, init?: RequestInit) => exports.default.fetch(`https://example.com${path}`, init);

describe("worker", () => {
  it("refuses /mcp without a token and points to the sign-in metadata", async () => {
    const response = await call("/mcp", { method: "POST" });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toContain("resource_metadata");
  });

  it("publishes OAuth discovery so Claude and ChatGPT can find /authorize", async () => {
    const response = await call("/.well-known/oauth-authorization-server");
    expect(response.status).toBe(200);
    const meta = (await response.json()) as Record<string, unknown>;
    expect(meta.authorization_endpoint).toBe("https://example.com/authorize");
    expect(meta.registration_endpoint).toBe("https://example.com/oauth/register");
  });

  it("plays the demo on /demo/mcp without signing in", async () => {
    const rpc = (method: string, params: Record<string, unknown> = {}, id = 1) =>
      call("/demo/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      });
    const json = async (response: Response) => {
      const body = await response.text();
      const data = body.startsWith("{") ? body : body.split("\n").find((line) => line.startsWith("data:"))!.slice(5);
      return JSON.parse(data);
    };

    const tools = await json(await rpc("tools/list"));
    const names = tools.result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["start_game", "next_contacts", "keep_contact", "let_go_contact", "thank_you_notes", "reset_demo"]));
    expect(names).not.toContain("list_contacts");
    for (const tool of tools.result.tools) expect(tool._meta.securitySchemes).toEqual([{ type: "noauth" }]);

    // The widget is listed once, at the address start_game names, and an earlier build's address still gets it.
    const widgetUri = tools.result.tools.find((tool: { name: string }) => tool.name === "start_game")._meta.ui.resourceUri;
    const listed = await json(await rpc("resources/list", {}, 3));
    expect(listed.result.resources.map((resource: { uri: string }) => resource.uri)).toEqual([widgetUri]);
    const current = await json(await rpc("resources/read", { uri: widgetUri }, 4));
    const earlier = await json(await rpc("resources/read", { uri: "ui://gobbler/contacts-earlier.html" }, 5));
    expect(earlier.result.contents[0].uri).toBe("ui://gobbler/contacts-earlier.html");
    expect(earlier.result.contents[0].mimeType).toBe("text/html;profile=mcp-app");
    expect(earlier.result.contents[0].text).toBe(current.result.contents[0].text);
    expect((await json(await rpc("resources/read", { uri: "ui://gobbler/something-else.html" }, 6))).error).toBeDefined();

    const started = await json(await rpc("tools/call", { name: "reset_demo", arguments: {} }, 2));
    expect(started.result.structuredContent.contacts).toHaveLength(5);
    expect(started.result.structuredContent.contacts[0].name).toBe("Agnes Okafor");

    // In the demo nobody is signed in, so keeps save no Gmail draft and the round end doesn't push the assistant to draft.
    // The assistant drafts on request instead, and each kept contact is drafted once.
    const five = started.result.structuredContent.contacts as { id: string }[];
    let last;
    for (const [i, c] of five.entries()) last = await json(await rpc("tools/call", { name: "keep_contact", arguments: { id: c.id, gratitude: "teaching me mah jong" } }, 10 + i));
    expect(last.result.structuredContent.draft).toBeUndefined();
    expect(last.result.content.map((part: { text: string }) => part.text).join(" ")).not.toContain("Gmail drafts");
    const notes = await json(await rpc("tools/call", { name: "thank_you_notes", arguments: {} }, 20));
    expect(notes.result.structuredContent.notes).toHaveLength(5);
    expect(notes.result.content[0].text).toContain("I kept you.");
    const again = await json(await rpc("tools/call", { name: "thank_you_notes", arguments: {} }, 21));
    expect(again.result.structuredContent.notes).toHaveLength(0);
  });

  it("serves a plain home page and 404s the rest", async () => {
    expect((await call("/")).status).toBe(200);
    expect((await call("/nope")).status).toBe(404);
  });

  it("serves Ben's landing page from landing/ at /", async () => {
    const home = await call("/");
    expect(home.status).toBe(200);
    expect(await home.text()).toContain("Gobbler");
  });

  it("serves the turkey favicon, and links it from the landing page and the Worker's own pages", async () => {
    const types = { "/favicon.ico": "image/vnd.microsoft.icon", "/turkey.svg": "image/svg+xml", "/apple-touch-icon.png": "image/png" };
    for (const [path, type] of Object.entries(types)) {
      const icon = await call(path);
      expect(icon.status).toBe(200);
      expect(icon.headers.get("Content-Type")).toBe(type);
    }
    for (const path of ["/", "/privacy"]) {
      const html = await (await call(path)).text();
      expect(html).toContain('<link rel="icon" type="image/svg+xml" href="turkey.svg">');
      expect(html).toContain('<link rel="icon" href="favicon.ico" sizes="32x32">');
    }
  });

  it("serves the same site at build40for40.com/gobbler/, and sends the app's routes to the app's own host", async () => {
    const fetchAt = (url: string) => exports.default.fetch(url, { redirect: "manual" });
    expect(await (await fetchAt("https://build40for40.com/gobbler/")).text()).toBe(await (await call("/")).text());
    expect((await fetchAt("https://build40for40.com/gobbler/widget-keep.png")).status).toBe(200);
    expect(await (await fetchAt("https://build40for40.com/gobbler/privacy")).text()).toContain("Google API Services User Data Policy");
    expect((await fetchAt("https://build40for40.com/gobbler?x=1")).headers.get("Location")).toBe("https://build40for40.com/gobbler/?x=1");
    const mcp = await fetchAt("https://build40for40.com/gobbler/mcp?x=1");
    expect(mcp.status).toBe(301);
    expect(mcp.headers.get("Location")).toBe("https://example.com/mcp?x=1");
    expect((await fetchAt("https://day19.40for40.workers.dev/mcp")).headers.get("Location")).toBe("https://example.com/mcp");
    // Other paths on the main site aren't ours, and the app's own host is never redirected.
    expect((await fetchAt("https://build40for40.com/gobblers")).status).not.toBe(301);
    expect((await call("/privacy")).status).toBe(200);
  });

  it("serves the privacy policy Google links to, and the home page links it", async () => {
    const privacy = await call("/privacy");
    expect(privacy.status).toBe(200);
    const text = await privacy.text();
    expect(text).toContain("Google API Services User Data Policy");
    expect(text).toContain("hello@40for40.app");
    expect(await (await call("/")).text()).toContain('href="privacy"');
  });
});
