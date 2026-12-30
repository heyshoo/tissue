import { env } from "cloudflare:workers";
import { Images } from "../src/images";
import { Pictures } from "../src/pictures";
import { TOO_SLOW } from "../src/stored";

// The tests change a page many times in a row, and look at what is in the bucket after each.
Pictures.restMs = 0;
// The buckets are files on this machine's disk, which other work may slow down. A test about slow ones sets its own.
Pictures.limitMs = Images.limitMs = 120_000;
TOO_SLOW.ms = 60_000;

// With the switch on no image stays in SQLite once it is in the bucket, so that whatever a test does has to get it back.
if ((env.IMAGES_LEAVE_SQLITE as string) === "yes") Images.mostBytes = 0;
