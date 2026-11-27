import {execFileSync} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const directory=await mkdtemp(join(tmpdir(),'coloring-push-'));
try {
 const payload=JSON.parse(await readFile(new URL('./test-page-picker.apns',import.meta.url),'utf8'));
 // RNFirebase ignores iOS notification taps without this FCM identifier.
 payload['gcm.message_id']=randomUUID();
 const file=join(directory,'notification.apns');
 await writeFile(file,JSON.stringify(payload));
 execFileSync('xcrun',['simctl','push',process.argv[2]??'booted','com.nexa.coloring',file],{stdio:'inherit'});
} finally {await rm(directory,{recursive:true,force:true});}
