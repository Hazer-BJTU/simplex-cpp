/** Test-only interruption between the target launch and hub.json publication. */
const fs = require('node:fs');
const { basename, dirname, join } = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const rename = fs.renameSync;
fs.renameSync = function (source, destination) {
    if (basename(destination) === 'hub.json') {
        const marker = join(dirname(destination), 'interrupt-after-lifecycle');
        if (fs.existsSync(marker)) {
            const previous = fs.readFileSync(marker, 'utf8');
            const row = JSON.parse(fs.readFileSync(source, 'utf8')).sessions.find(s => s.id === 'test');
            if (row?.process?.state === 'running' && row.process.lifecycle_id !== previous) {
                fs.unlinkSync(marker);
                process.exit(76);
            }
        }
    }
    return rename(source, destination);
};
syncBuiltinESMExports();
