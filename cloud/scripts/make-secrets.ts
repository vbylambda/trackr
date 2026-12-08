// Prints two strong random secrets for `wrangler secret put`.
import { randomBytes } from "node:crypto";

const token = randomBytes(32).toString("base64url");
const key = randomBytes(32).toString("base64url");
console.log(`API_TOKEN (the password your devices use; keep it, you'll paste it into the app):
  ${token}

TOKEN_KEY (encrypts the Spotify tokens stored in D1; you never need it again):
  ${key}

Now run each command and paste the matching value when asked:
  npx wrangler secret put API_TOKEN
  npx wrangler secret put TOKEN_KEY`);
