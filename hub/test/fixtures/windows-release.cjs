// Offline release server for an actual install-worker CLI process. Only the
// network response is substituted; URL selection, verification, native locks,
// startup probes, publication and recovery run from the Hub under test.
const { createReadStream, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { basename, dirname, join } = require('node:path');
const { Readable } = require('node:stream');

const file = process.env.SIMPLEX_TEST_ARCHIVE;
const archive = basename(file);
const match = /^simplex-worker-(v\d+\.\d+\.\d+)-windows-x86_64-msvc\.tar\.gz$/.exec(archive);
if (!match) throw new Error('Expected a Windows worker test archive');
const tag = match[1];
const repository = 'Hazer-BJTU/simplex-cpp';
const base = 'https://github.com/' + repository + '/releases/download/' + tag + '/';
const api = 'https://api.github.com/repos/' + repository + '/releases/';
const transport = createRequire(process.argv[1])('undici');
transport.fetch = async url => {
    if (url === api + 'latest' || url === api + 'tags/' + tag) return Response.json({
        tag_name: tag, draft: false, prerelease: false,
        assets: [archive, 'SHA256SUMS'].map(name => ({ name, browser_download_url: base + name })),
    });
    if (url === base + 'SHA256SUMS') return new Response(readFileSync(join(dirname(file), 'SHA256SUMS')));
    if (url === base + archive) return new Response(Readable.toWeb(createReadStream(file)));
    throw new Error('Unexpected offline release URL: ' + url);
};
