// Downloads and checks a copy of the live database. Changes nothing on the server.
//   npm run backup
import { main, summary, Wrangler } from "./wrangler.js";

main(async () => {
  console.log("Downloading the server's database...");
  const { file, counts } = new Wrangler().backup("manual");
  console.log(`Checked and saved: ${summary(counts)}\n  ${file}`);
});
