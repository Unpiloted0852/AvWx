// Reads NOAA weather radar files in the page: Level 3 super-resolution base reflectivity
// (product N0B) and the live Level 2 stream. Written from NOAA's published format documents
// (RDA/RPG ICD 2620002, RPG/Class 1 User ICD 2620001) and the bzip2 format.
//
// Both kinds are put on the same grid: 720 half-degree wedges by 1840 gates of 250 m, one byte
// each. 0 and 1 mean nothing measured; otherwise the echo is (value - 2) / 2 - 32 dBZ.
var nexradLibrary = () => {
    const AZIMUTHS = 720, GATES = 1840, GATE_KM = 0.25;

    // --- bzip2 ---
    // Unpacks the bzip2 stream at the start of "input"
    function bunzip2(input) {
        // The next bits wait at the top end of "hold"
        let at = 0, hold = 0, held = 0;
        const fill = () => {
            while (held <= 24) { hold |= (at < input.length ? input[at] : 0) << (24 - held); at++; held += 8; }
            if (at > input.length + 8) throw new Error('bzip2: data ends early');
        };
        const bits = n => {
            if (held < n) fill();
            const v = hold >>> (32 - n);
            hold <<= n; held -= n;
            return v;
        };
        if (bits(8) !== 66 || bits(8) !== 90 || bits(8) !== 104) throw new Error('bzip2: not a bzip2 stream');
        const blockMax = (bits(8) - 48) * 100000;
        if (!(blockMax >= 100000 && blockMax <= 900000)) throw new Error('bzip2: bad block size');
        const tt = new Uint32Array(blockMax);
        let out = new Uint8Array(Math.max(65536, input.length * 8)), size = 0;

        for (;;) {
            const magic = [bits(16), bits(16), bits(16)];
            bits(16); bits(16); // checksum
            if (magic[0] === 0x1772) break; // end of stream
            if (magic[0] !== 0x3141 || magic[1] !== 0x5926 || magic[2] !== 0x5359) throw new Error('bzip2: bad block');
            if (bits(1)) throw new Error('bzip2: randomised block');
            const origin = (bits(12) << 12) | bits(12);

            const groups = bits(16), symbols = [];
            for (let i = 0; i < 16; i++) {
                if (!(groups & (0x8000 >> i))) continue;
                const used = bits(16);
                for (let j = 0; j < 16; j++) if (used & (0x8000 >> j)) symbols.push(i * 16 + j);
            }
            const alphabet = symbols.length + 2;
            const tableCount = bits(3), selectorCount = bits(15);
            if (tableCount < 2 || tableCount > 6 || !selectorCount) throw new Error('bzip2: bad tables');
            const order = [0, 1, 2, 3, 4, 5], selectors = new Uint8Array(selectorCount);
            for (let i = 0; i < selectorCount; i++) {
                let j = 0;
                while (bits(1)) if (++j >= tableCount) throw new Error('bzip2: bad selector');
                const t = order.splice(j, 1)[0];
                order.unshift(t);
                selectors[i] = t;
            }
            const tables = [];
            for (let t = 0; t < tableCount; t++) {
                const lengths = [];
                let len = bits(5);
                for (let i = 0; i < alphabet; i++) {
                    while (bits(1)) len += bits(1) ? -1 : 1;
                    if (len < 1 || len > 20) throw new Error('bzip2: bad code length');
                    lengths.push(len);
                }
                // Canonical Huffman code: per length, the first code and where its symbols start
                const count = new Int32Array(22), first = new Int32Array(22), start = new Int32Array(22);
                lengths.forEach(l => count[l]++);
                for (let l = 1, code = 0, index = 0; l <= 20; l++) {
                    first[l] = code; start[l] = index;
                    code = (code + count[l]) << 1;
                    index += count[l];
                }
                const next = start.slice(), sorted = new Uint16Array(alphabet);
                lengths.forEach((l, i) => { sorted[next[l]++] = i; });
                // Codes of up to 10 bits are looked up in one go
                const quick = new Uint16Array(1024);
                for (let l = 1; l <= 10; l++) {
                    for (let k = 0; k < count[l]; k++) {
                        const at10 = (first[l] + k) << (10 - l);
                        quick.fill(sorted[start[l] + k] << 4 | l, at10, at10 + (1 << (10 - l)));
                    }
                }
                tables.push({ count, first, start, sorted, quick });
            }

            // Huffman, run lengths and move-to-front
            const mtf = Uint8Array.from(symbols), counts = new Int32Array(256), endOfBlock = alphabet - 1;
            let n = 0, group = 0, left = 0, table = null, run = 0, runBit = 1;
            for (;;) {
                if (!left) {
                    if (group >= selectorCount) throw new Error('bzip2: out of selectors');
                    table = tables[selectors[group++]];
                    left = 50;
                }
                left--;
                if (held < 20) fill();
                let symbol = table.quick[hold >>> 22];
                if (symbol) {
                    const len = symbol & 15;
                    symbol >>= 4;
                    hold <<= len; held -= len;
                } else {
                    let len = 10, offset;
                    do {
                        if (++len > 20) throw new Error('bzip2: bad code');
                        offset = (hold >>> (32 - len)) - table.first[len];
                    } while (offset < 0 || offset >= table.count[len]);
                    hold <<= len; held -= len;
                    symbol = table.sorted[table.start[len] + offset];
                }
                if (symbol < 2) { run += runBit << symbol; runBit <<= 1; continue; }
                if (run) {
                    if (n + run > blockMax) throw new Error('bzip2: block too long');
                    tt.fill(mtf[0], n, n + run);
                    counts[mtf[0]] += run;
                    n += run; run = 0; runBit = 1;
                }
                if (symbol === endOfBlock) break;
                const byte = mtf[symbol - 1];
                for (let i = symbol - 1; i > 0; i--) mtf[i] = mtf[i - 1];
                mtf[0] = byte;
                if (n >= blockMax) throw new Error('bzip2: block too long');
                tt[n++] = byte;
                counts[byte]++;
            }
            if (origin >= n) throw new Error('bzip2: bad origin');

            // Undo the Burrows-Wheeler transform, then the first run-length step
            for (let i = 0, sum = 0; i < 256; i++) { const c = counts[i]; counts[i] = sum; sum += c; }
            for (let i = 0; i < n; i++) tt[counts[tt[i] & 255]++] |= i << 8;
            let pos = tt[origin] >>> 8, repeat = 0, last = -1;
            for (let i = 0; i < n; i++) {
                const entry = tt[pos], byte = entry & 255;
                pos = entry >>> 8;
                if (size + 256 > out.length) { const bigger = new Uint8Array(out.length * 2); bigger.set(out); out = bigger; }
                if (repeat === 4) { out.fill(last, size, size + byte); size += byte; repeat = 0; last = -1; continue; }
                repeat = byte === last ? repeat + 1 : 1;
                last = byte;
                out[size++] = byte;
            }
        }
        return out.subarray(0, size);
    }

    const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const dayTime = (day, ms) => (day - 1) * 86400000 + ms; // days are counted from 1 = 1 January 1970

    function emptyGrid() { return new Uint8Array(AZIMUTHS * GATES); }

    // Puts one radial into the grid, over every half-degree wedge whose middle it covers
    function putRadial(grid, start, width, gates) {
        const from = Math.ceil(start * 2 - 0.5 - 1e-6), to = Math.ceil((start + width) * 2 - 0.5 - 1e-6);
        for (let i = from; i < to; i++) grid.set(gates, (((i % AZIMUTHS) + AZIMUTHS) % AZIMUTHS) * GATES);
        return [from, to];
    }

    // --- Level 3, product 153 ---
    function level3(bytes) {
        const v = view(bytes);
        let at = -1;
        for (let i = 0; i < 80 && i + 120 < bytes.length; i++) {
            if (v.getInt16(i) === 153 && v.getInt16(i + 18) === -1 && v.getInt16(i + 30) === 153) { at = i; break; }
        }
        if (at < 0) throw new Error('not a super-resolution reflectivity file');
        const half = n => at + (n - 1) * 2; // the format document counts in half-words from 1
        const low = v.getInt16(half(31)) / 10, step = v.getInt16(half(32)) / 10;
        let block = bytes.subarray(at + 120);
        if (v.getInt16(half(51)) === 1) block = bunzip2(block);
        const b = view(block);
        let p = 16; // past the symbology and layer headers
        if (b.getInt16(0) !== -1 || b.getInt16(p) !== 16) throw new Error('unexpected radar data packet');
        const firstBin = b.getInt16(p + 2), bins = b.getInt16(p + 4), radials = b.getInt16(p + 12);
        p += 14;
        const same = low === -32 && step === 0.5;
        const convert = new Uint8Array(256);
        for (let i = 2; i < 256; i++) convert[i] = same ? i : Math.max(0, Math.min(255, Math.round((low + (i - 2) * step + 32) * 2) + 2));
        const grid = emptyGrid(), filled = new Uint8Array(AZIMUTHS), gates = new Uint8Array(GATES);
        for (let r = 0; r < radials; r++) {
            const length = b.getUint16(p), start = b.getInt16(p + 2) / 10, width = b.getInt16(p + 4) / 10;
            p += 6;
            gates.fill(0);
            for (let i = 0; i < bins && i < length && i + firstBin < GATES; i++) gates[i + firstBin] = convert[block[p + i]];
            const [from, to] = putRadial(grid, start, width, gates);
            for (let i = from; i < to; i++) filled[((i % AZIMUTHS) + AZIMUTHS) % AZIMUTHS] = 1;
            p += length;
        }
        // Rounded angles can leave a single wedge without a radial: repeat its neighbour
        for (let i = 0; i < AZIMUTHS; i++) {
            const before = (i + AZIMUTHS - 1) % AZIMUTHS;
            if (!filled[i] && filled[before]) grid.copyWithin(i * GATES, before * GATES, (before + 1) * GATES);
        }
        return {
            grid, radials,
            time: dayTime(v.getUint16(half(21)), v.getUint32(half(22)) * 1000),
            elevation: v.getInt16(half(30)) / 10,
            lat: v.getInt32(half(11)) / 1000, lon: v.getInt32(half(13)) / 1000
        };
    }

    // --- Level 2, live pieces ---
    // The records of one piece of a volume, unpacked. Each has its length in front.
    function records(bytes) {
        const v = view(bytes), out = [];
        let at = bytes[0] === 65 && bytes[1] === 82 ? 24 : 0; // "AR2V...": a volume's first piece has a title
        while (at + 4 < bytes.length) {
            const length = Math.abs(v.getInt32(at));
            if (!length || at + 4 + length > bytes.length) break;
            out.push(bunzip2(bytes.subarray(at + 4, at + 4 + length)));
            at += 4 + length;
        }
        return out;
    }

    function* messages(record) {
        const v = view(record);
        let at = 0;
        while (at + 28 <= record.length) {
            const type = record[at + 15], size = v.getUint16(at + 12) * 2;
            yield { type, body: at + 28, v };
            at += type === 31 ? 12 + size : 2432;
        }
    }

    // One piece of a volume: its reflectivity radials, and the scan plan if it is the first piece
    function level2(bytes) {
        const radials = [];
        let plan = null;
        for (const record of records(bytes)) {
            for (const { type, body, v } of messages(record)) {
                if (type === 5 && !plan) {
                    const cuts = v.getUint16(body + 6);
                    if (!cuts || cuts > 40) continue;
                    plan = [];
                    for (let i = 0; i < cuts; i++) {
                        const c = body + 22 + i * 46;
                        plan.push({ elevation: v.getUint16(c) * 180 / 32768, surveillance: record[c + 3] === 1, half: !!(record[c + 4] & 1) });
                    }
                } else if (type === 31) {
                    const blocks = v.getUint16(body + 30);
                    const radial = {
                        time: dayTime(v.getUint16(body + 8), v.getUint32(body + 4)),
                        azimuth: v.getFloat32(body + 12), width: record[body + 20] === 1 ? 0.5 : 1,
                        cut: record[body + 22], elevation: v.getFloat32(body + 24), doppler: false, gates: null
                    };
                    for (let i = 0; i < blocks && i < 10; i++) {
                        const m = body + v.getUint32(body + 32 + i * 4);
                        if (m === body || m + 28 > record.length) continue;
                        const name = String.fromCharCode(record[m + 1], record[m + 2], record[m + 3]);
                        if (name === 'VEL') radial.doppler = true;
                        if (name !== 'REF' || record[m + 19] !== 8) continue;
                        const count = v.getUint16(m + 8), first = v.getUint16(m + 10) / 1000, spacing = v.getUint16(m + 12) / 1000;
                        const scale = v.getFloat32(m + 20), offset = v.getFloat32(m + 24);
                        const gates = new Uint8Array(GATES), each = Math.max(1, Math.round(spacing / GATE_KM));
                        const from = Math.round((first - spacing / 2) / GATE_KM);
                        for (let g = 0; g < count; g++) {
                            const raw = record[m + 28 + g];
                            if (raw < 2) continue;
                            const value = scale === 2 && offset === 66 ? raw : Math.max(2, Math.min(255, Math.round(((raw - offset) / scale + 32) * 2) + 2));
                            for (let k = 0; k < each; k++) { const j = from + g * each + k; if (j >= 0 && j < GATES) gates[j] = value; }
                        }
                        radial.gates = gates;
                    }
                    radials.push(radial);
                }
            }
        }
        return { radials, plan };
    }

    // Which numbered pieces of a volume hold the lowest tilt's rain picture. Piece 1 is the
    // introduction; after it every tilt takes 6 pieces at half-degree steps, else 3.
    function lowestPieces(plan) {
        const low = Math.min(...plan.map(c => c.elevation)) + 0.15, wanted = [];
        let piece = 2;
        plan.forEach(c => {
            const pieces = c.half ? 6 : 3;
            if (c.surveillance && c.elevation <= low) for (let i = 0; i < pieces; i++) wanted.push(piece + i);
            piece += pieces;
        });
        return { wanted: new Set(wanted), low, last: piece - 1 };
    }

    const STATIONS = `
KABR|Aberdeen|45.4558|-98.4130
KABX|Albuquerque|35.1497|-106.8239
KAKQ|Norfolk|36.9839|-77.0075
KAMA|Amarillo|35.2333|-101.7093
KAMX|Miami|25.6105|-80.4130
KAPX|NCL Michigan|44.9063|-84.7195
KARX|La Crosse|43.8228|-91.1911
KATX|Seattle|48.1946|-122.4957
KBBX|Beale AFB|39.4961|-121.6316
KBGM|Binghamton|42.1997|-75.9847
KBHX|Eureka (Bunker Hill)|40.4983|-124.2922
KBIS|Bismarck|46.7708|-100.7603
KBLX|Billings|45.8538|-108.6068
KBMX|Birmingham|33.1719|-86.7697
KBOX|Boston|41.9558|-71.1369
KBRO|Brownsville|25.9155|-97.4186
KBUF|Buffalo|42.9486|-78.7369
KBYX|Key West|24.5969|-81.7033
KCAE|Columbia|33.9486|-81.1186
KCBW|Caribou|46.0392|-67.8064
KCBX|Boise|43.4902|-116.2360
KCCX|State College|40.9231|-78.0039
KCLE|Cleveland|41.4130|-81.8600
KCLX|Charleston,SC|32.6555|-81.0422
KCRP|Corpus Christi|27.7839|-97.5108
KCXX|Burlington|44.5111|-73.1664
KCYS|Cheyenne|41.1519|-104.8061
KDAX|Sacramento|38.5011|-121.6778
KDDC|Dodge City|37.7608|-99.9689
KDFX|Laughlin AFB|29.2725|-100.2803
KDGX|Jackson/Brandon,MS|32.2800|-89.9844
KDIX|Philadelphia|39.9469|-74.4107
KDLH|Duluth|46.8369|-92.2097
KDMX|Des Moines|41.7311|-93.7228
KDOX|Dover AFB|38.8255|-75.4400
KDTX|Detroit|42.7000|-83.4717
KDVN|Quad Cities|41.6117|-90.5808
KDYX|Dyess AFB|32.5383|-99.2542
KEAX|Pleasant Hill|38.8102|-94.2645
KEMX|Tucson|31.8936|-110.6303
KENX|Albany|42.5866|-74.0641
KEOX|Ft Rucker|31.4606|-85.4594
KEPZ|El Paso|31.8730|-106.6980
KESX|Las Vegas|35.7011|-114.8914
KEVX|Eglin Afb|30.5650|-85.9217
KEWX|Austin/San Antonio|29.7040|-98.0286
KEYX|Edwards AFB|35.0978|-117.5607
KFCX|Roanoke|37.0242|-80.2742
KFDR|Altus AFB|34.3622|-98.9767
KFDX|Cannon AFB|34.6342|-103.6189
KFFC|Atlanta|33.3633|-84.5658
KFSD|Sioux Falls|43.5878|-96.7289
KFSX|Flagstaff|34.5743|-111.1984
KFTG|Denver|39.7866|-104.5458
KFWS|Dallas/Ft Worth|32.5728|-97.3031
KGGW|Glasgow|48.2064|-106.6247
KGJX|Grand Junction|39.0622|-108.2138
KGLD|Goodland|39.3669|-101.7003
KGRB|Green Bay|44.4986|-88.1111
KGRK|Ft Hood|30.7217|-97.3828
KGRR|Grand Rapids|42.8939|-85.5449
KGSP|Greer|34.8833|-82.2198
KGWX|Columbus AFB|33.8969|-88.3292
KGYX|Portland,ME|43.8913|-70.2564
KHDC|Hammond|30.5196|-90.4074
KHDX|Holloman AFB|33.0770|-106.1200
KHGX|Houston|29.4719|-95.0789
KHNX|San Joaquin Valley|36.3142|-119.6321
KHPX|Ft Campbell|36.7367|-87.2850
KHTX|Northeast Alabama|34.9305|-86.0836
KICT|Wichita|37.6544|-97.4430
KICX|Cedar City|37.5910|-112.8622
KILN|Cincinnati|39.4203|-83.8217
KILX|Lincoln|40.1505|-89.3368
KIND|Indianapolis|39.7075|-86.2803
KINX|Tulsa|36.1750|-95.5641
KIWA|Phoenix|33.2892|-111.6700
KIWX|Northern Indiana|41.3586|-85.7000
KJAX|Jacksonville|30.4846|-81.7019
KJGX|Robins AFB|32.6750|-83.3511
KJKL|Jackson,KY|37.5908|-83.3131
KLBB|Lubbock|33.6541|-101.8142
KLCH|Lake Charles|30.1253|-93.2159
KLGX|Langley Hill|47.1169|-124.1066
KLNX|North Platte|41.9579|-100.5762
KLOT|Chicago|41.6044|-88.0844
KLRX|Elko|40.7397|-116.8028
KLSX|St Louis|38.6989|-90.6828
KLTX|Wilmington|33.9892|-78.4292
KLVX|Louisville|37.9753|-85.9439
KLWX|Sterling|38.9761|-77.4875
KLZK|Little Rock|34.8364|-92.2619
KMAF|Midland/Odessa|31.9435|-102.1892
KMAX|Medford|42.0811|-122.7173
KMBX|Minot AFB|48.3925|-100.8644
KMHX|Morehead City|34.7758|-76.8764
KMKX|Milwaukee|42.9678|-88.5506
KMLB|Melbourne|28.1131|-80.6544
KMOB|Mobile|30.6794|-88.2397
KMPX|Minneapolis|44.8489|-93.5655
KMQT|Marquette|46.5311|-87.5483
KMRX|Knoxville|36.1683|-83.4019
KMSX|Missoula|47.0411|-113.9861
KMTX|Salt Lake City|41.2628|-112.4478
KMUX|San Francisco|37.1552|-121.8984
KMVX|Fargo/Grand Forks|47.5281|-97.3250
KMXX|Maxwell AFB|32.5366|-85.7897
KNKX|San Diego|32.9189|-117.0419
KNQA|Memphis|35.3447|-89.8733
KOAX|Omaha|41.3203|-96.3668
KOHX|Nashville|36.2472|-86.5625
KOKX|Brookhaven|40.8655|-72.8639
KOTX|Spokane|47.6805|-117.6258
KPAH|Paducah|37.0683|-88.7719
KPBZ|Pittsburgh|40.5317|-80.2179
KPDT|Pendleton|45.6906|-118.8529
KPOE|Ft Polk|31.1553|-92.9758
KPUX|Pueblo|38.4594|-104.1814
KRAX|Raleigh/Durham|35.6653|-78.4900
KRGX|Reno|39.7540|-119.4620
KRIW|Riverton/Lander|43.0661|-108.4773
KRLX|Charleston,WV|38.3111|-81.7228
KRTX|Portland,OR|45.7150|-122.9650
KSFX|Pocatello|43.1056|-112.6861
KSGF|Springfield|37.2353|-93.4003
KSHV|Shreveport|32.4508|-93.8412
KSJT|San Angelo|31.3711|-100.4922
KSOX|Santa Ana Mts|33.8177|-117.6360
KSRX|Western Arkansas|35.2904|-94.3619
KTBW|Tampa|27.7053|-82.4019
KTFX|Great Falls|47.4597|-111.3853
KTLH|Tallahassee|30.3975|-84.3289
KTLX|Norman|35.3331|-97.2777
KTWX|Topeka|38.9969|-96.2325
KTYX|Ft Drum|43.7558|-75.6800
KUDX|Rapid City|44.1247|-102.8300
KUEX|Grand Island|40.3208|-98.4419
KVAX|Moody AFB|30.8903|-83.0018
KVBX|Vandenberg AFB|34.8385|-120.3979
KVNX|Vance AFB|36.7408|-98.1275
KVTX|Los Angeles|34.4117|-119.1786
KVWX|Evansville,IN|38.2602|-87.7245
KYUX|Yuma|32.4953|-114.6567
PABC|Bethel|60.7919|-161.8764
PACG|Sitka|56.8528|-135.5291
PAEC|Nome|64.5114|-165.2950
PAHG|Kenai|60.7259|-151.3514
PAIH|Middleton Island|59.4619|-146.3011
PAKC|King Salmon|58.6794|-156.6294
PAPD|Fairbanks Faa|65.0351|-147.5014
PGUA|Andersen AFB|13.4558|144.8111
PHKI|South Kauai|21.8939|-159.5525
PHKM|Kamuela/Kohala Apt|20.1253|-155.7778
PHMO|Molokai|21.1328|-157.1803
PHWA|South Shore|19.0950|-155.5689
RKJK|Kunsan AB|35.9242|126.6222
RKSG|Camp Humphreys|37.2076|127.2856
TJUA|San Juan|18.1157|-66.0782`.trim().split('\n').map(line => {
        const [id, name, lat, lon] = line.split('|');
        return { id, name, lat: +lat, lon: +lon };
    });

    return { AZIMUTHS, GATES, GATE_KM, STATIONS, bunzip2, emptyGrid, putRadial, level3, level2, lowestPieces };
};
var nexrad = nexradLibrary();

// Runs level3 or level2 on a file, in the background where the browser allows it so that the
// map does not stutter, otherwise right here
var nexradRead = (() => {
    let worker = null, tried = false, proven = false, count = 0;
    const waiting = new Map();
    function start() {
        tried = true;
        try {
            const code = `const nexrad = (${nexradLibrary})();
                onmessage = e => {
                    const { id, kind, bytes } = e.data;
                    try { postMessage({ id, result: nexrad[kind](bytes) }); }
                    catch (error) { postMessage({ id, error: String(error && error.message || error) }); }
                };`;
            const made = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
            made.onmessage = e => {
                proven = true;
                const job = waiting.get(e.data.id);
                waiting.delete(e.data.id);
                if (!job) return;
                if (e.data.error) job.reject(new Error(e.data.error)); else job.resolve(e.data.result);
            };
            // Not allowed here, or no answer: do the waiting jobs, and later ones, on the page
            const giveUp = made.onerror = () => {
                if (worker !== made) return;
                made.terminate();
                worker = null;
                waiting.forEach(job => job.here());
                waiting.clear();
            };
            worker = made;
            setTimeout(() => { if (!proven) giveUp(); }, 5000);
        } catch (e) { worker = null; }
    }
    return (kind, bytes) => new Promise((resolve, reject) => {
        const here = () => { try { resolve(nexrad[kind](bytes)); } catch (e) { reject(e); } };
        if (!tried) start();
        if (!worker) return here();
        const id = ++count;
        waiting.set(id, { resolve, reject, here });
        worker.postMessage({ id, kind, bytes });
    });
})();
if (typeof module !== 'undefined') module.exports = nexrad;
