import { generateKeyPairSync, sign } from "node:crypto";

function der(tag, ...parts) {
  const bytes = Buffer.concat(parts);
  const hex = bytes.length.toString(16).padStart(Math.ceil(bytes.length.toString(16).length / 2) * 2, "0");
  const length = Buffer.from(hex, "hex");
  return Buffer.concat([Buffer.from([tag]), bytes.length < 128 ? Buffer.from([bytes.length]) : Buffer.concat([Buffer.from([128 + length.length]), length]), bytes]);
}

export function managedStartupTlsFixture() {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const algorithm = Buffer.from("300d06092a864886f70d01010b0500", "hex");
  const name = der(0x30, der(0x31, der(0x30, Buffer.from("0603550403", "hex"), der(0x0c, Buffer.from("inert-local-fixture")))));
  const validity = der(0x30, der(0x17, Buffer.from("260101000000Z")), der(0x17, Buffer.from("360101000000Z")));
  const body = der(0x30, Buffer.from([0x02, 0x01, 0x01]), algorithm, name, validity, name,
    keys.publicKey.export({ format: "der", type: "spki" }));
  const certificate = der(0x30, body, algorithm, der(0x03, Buffer.from([0]), sign("sha256", body, keys.privateKey)));
  return {
    key: keys.privateKey.export({ format: "pem", type: "pkcs8" }),
    cert: "-----BEGIN CERTIFICATE-----\n" + certificate.toString("base64").match(/.{1,64}/g).join("\n") + "\n-----END CERTIFICATE-----\n",
  };
}
