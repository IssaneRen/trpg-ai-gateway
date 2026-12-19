import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { Doc, encodeStateAsUpdate } from "yjs";
import { FuTables } from "./fu-table.js";

it("keeps atlas images private and readable after the live layer is removed", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE accounts(id TEXT,nickname TEXT,deleted INTEGER); INSERT INTO accounts VALUES('a','A',0),('b','B',0)");
    const tables = new FuTables(db);
    tables.create("a");
    tables.create("b");
    const image = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=", "base64");
    const { id } = tables.uploadAsset("a", "a", "layer.png", image);
    const draft = new Doc();
    draft.getMap("atlasLayers").set("base", { name: "第一版", asset: id });
    const send = (owner = "a") => tables.append(owner, owner, encodeStateAsUpdate(draft));
    expect(() => send("b")).toThrow(/失效/);
    send();
    expect(() => tables.removeAsset("a", "a", id)).toThrow(/地图/);
    tables.saveArchive("a", "a", { mode:"create", name:"初版", rev:1, episode:0, version:0 });
    draft.getMap("atlasLayers").delete("base");
    send();
    expect(() => tables.removeAsset("a", "a", id)).toThrow(/地图/);
    expect(Buffer.from(tables.asset("a", "a", id).data)).toEqual(image);
    const second = tables.uploadAsset("a", "a", "draft.png", image);
    draft.getMap("atlasLayers").set("base", { asset: second.id });
    send();
    draft.getMap("atlasLayers").delete("base");
    send();
    tables.removeAsset("a", "a", second.id);
    expect(tables.assets("a", "a").items).toHaveLength(1);
  } finally { db.close(); }
});
