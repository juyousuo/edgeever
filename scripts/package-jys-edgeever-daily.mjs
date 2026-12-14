import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const here=path.dirname(fileURLToPath(import.meta.url));
const [target]=process.argv.slice(2);
if (!target || !path.isAbsolute(target) || path.normalize(target)!==target || !/^jys-edgeever-daily(?:-staged)?$/.test(path.basename(target))
    || fs.existsSync(target)) throw new Error("Supply a new absolute staging folder named jys-edgeever-daily.");
const parent=path.dirname(target);
if (!fs.statSync(parent).isDirectory() || fs.realpathSync(parent).toLowerCase()!==parent.toLowerCase())
  throw new Error("Use a real local staging directory.");
fs.mkdirSync(target,{mode:0o700});
for (const name of ["hermes_daily_device_host.py","hermes_daily_lane.py","hermes_native_lane.py","hermes_exact_owner_transport.py",
  "hermes_exact_owner_exchange.py","edgeever-work-item-device-client.mjs","edgeever-work-item-device-windows.mjs"]) {
  fs.copyFileSync(path.join(here,name),path.join(target,name),fs.constants.COPYFILE_EXCL);
}
for (const name of ["plugin.yaml","__init__.py"])
  fs.copyFileSync(path.join(here,"jys_edgeever_daily_plugin",name),path.join(target,name),fs.constants.COPYFILE_EXCL);
process.stdout.write("Prepared a staged package. No profile or device credentials changed.\n");
