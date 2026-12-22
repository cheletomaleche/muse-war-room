/* Muse Amigos QR encoder — written for this project (no external
 * dependency, nothing leaves the browser: the one-time login code in
 * the QR must never be sent to a third-party QR API).
 *
 * Byte mode, error-correction level M, versions 1-10 (auto-picked),
 * which covers login URLs up to ~213 bytes. Exposes:
 *   window.WarRoomQR.draw(canvas, text)  -> true/false
 *   window.WarRoomQR.matrix(text)        -> { size, modules } | null
 */
(function () {
  'use strict';

  // [totalCodewords, ecPerBlock, [[blockCount, dataPerBlock], ...]]
  var EC_TABLE_M = [
    null,
    [26, 10, [[1, 16]]],
    [44, 16, [[1, 28]]],
    [70, 26, [[1, 44]]],
    [100, 18, [[2, 32]]],
    [134, 24, [[2, 43]]],
    [172, 16, [[4, 27]]],
    [196, 18, [[4, 31]]],
    [242, 22, [[2, 38], [2, 39]]],
    [292, 22, [[3, 36], [2, 37]]],
    [346, 26, [[4, 43], [1, 44]]],
  ];
  var ALIGN_CENTERS = [
    null, [], [6, 18], [6, 22], [6, 26], [6, 30],
    [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
  ];
  var REMAINDER_BITS = [0, 0, 7, 7, 7, 7, 7, 0, 0, 0, 0];

  // GF(256) tables, primitive polynomial x^8+x^4+x^3+x^2+1 (0x11d).
  var GF_EXP = new Array(512);
  var GF_LOG = new Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) GF_EXP[j] = GF_EXP[j - 255];
  })();

  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGenerator(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1).fill(0);
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= gfMul(poly[j], GF_EXP[i]);
        next[j + 1] ^= poly[j];
      }
      poly = next;
    }
    return poly; // coefficients, highest degree last
  }

  function rsRemainder(data, ecLen) {
    var gen = rsGenerator(ecLen);
    var rem = new Array(ecLen).fill(0);
    for (var i = 0; i < data.length; i++) {
      var factor = data[i] ^ rem.shift();
      rem.push(0);
      if (factor !== 0) {
        for (var j = 0; j < ecLen; j++) {
          rem[j] ^= gfMul(gen[ecLen - 1 - j], factor);
        }
      }
    }
    return rem;
  }

  function dataCapacity(version) {
    var groups = EC_TABLE_M[version][2];
    var total = 0;
    for (var i = 0; i < groups.length; i++) total += groups[i][0] * groups[i][1];
    return total;
  }

  function encodeDataCodewords(bytes, version) {
    var capacityBits = dataCapacity(version) * 8;
    var bits = [];
    function push(value, length) {
      for (var i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1);
    }
    push(0x4, 4); // byte mode
    push(bytes.length, version >= 10 ? 16 : 8);
    for (var i = 0; i < bytes.length; i++) push(bytes[i], 8);
    // Terminator + byte alignment + pad bytes EC 11.
    var terminator = Math.min(4, capacityBits - bits.length);
    for (var t = 0; t < terminator; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    var pads = [0xec, 0x11];
    for (var p = 0; bits.length < capacityBits; p++) push(pads[p % 2], 8);
    var out = [];
    for (var k = 0; k < bits.length; k += 8) {
      var byte = 0;
      for (var b = 0; b < 8; b++) byte = (byte << 1) | bits[k + b];
      out.push(byte);
    }
    return out;
  }

  function interleave(dataCodewords, version) {
    var ecLen = EC_TABLE_M[version][1];
    var groups = EC_TABLE_M[version][2];
    var blocks = [];
    var offset = 0;
    groups.forEach(function (group) {
      for (var i = 0; i < group[0]; i++) {
        var data = dataCodewords.slice(offset, offset + group[1]);
        offset += group[1];
        blocks.push({ data: data, ec: rsRemainder(data, ecLen) });
      }
    });
    var out = [];
    var maxData = Math.max.apply(null, blocks.map(function (b) { return b.data.length; }));
    for (var i = 0; i < maxData; i++) {
      blocks.forEach(function (b) { if (i < b.data.length) out.push(b.data[i]); });
    }
    for (var j = 0; j < ecLen; j++) {
      blocks.forEach(function (b) { out.push(b.ec[j]); });
    }
    return out;
  }

  function buildMatrix(version) {
    var size = version * 4 + 17;
    var modules = [];
    var reserved = [];
    for (var y = 0; y < size; y++) {
      modules.push(new Array(size).fill(0));
      reserved.push(new Array(size).fill(false));
    }
    function set(x, y, value) {
      if (x < 0 || y < 0 || x >= size || y >= size) return;
      modules[y][x] = value;
      reserved[y][x] = true;
    }
    function finder(cx, cy) {
      for (var dy = -4; dy <= 4; dy++) {
        for (var dx = -4; dx <= 4; dx++) {
          var dist = Math.max(Math.abs(dx), Math.abs(dy));
          set(cx + dx, cy + dy, dist !== 2 && dist !== 4 ? 1 : 0);
        }
      }
    }
    finder(3, 3);
    finder(size - 4, 3);
    finder(3, size - 4);
    // Timing patterns.
    for (var i = 8; i < size - 8; i++) {
      set(i, 6, i % 2 === 0 ? 1 : 0);
      set(6, i, i % 2 === 0 ? 1 : 0);
    }
    // Alignment patterns.
    var centers = ALIGN_CENTERS[version];
    centers.forEach(function (cy) {
      centers.forEach(function (cx) {
        var nearFinder =
          (cx <= 8 && cy <= 8) || (cx >= size - 9 && cy <= 8) || (cx <= 8 && cy >= size - 9);
        if (nearFinder) return;
        for (var dy = -2; dy <= 2; dy++) {
          for (var dx = -2; dx <= 2; dx++) {
            set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1 ? 1 : 0);
          }
        }
      });
    });
    // Reserve format information areas (+ dark module).
    for (var f = 0; f < 9; f++) {
      if (!reserved[8][f]) set(f, 8, 0);
      if (!reserved[f][8]) set(8, f, 0);
    }
    for (var g = 0; g < 8; g++) {
      set(size - 1 - g, 8, 0);
      set(8, size - 1 - g, 0);
    }
    set(8, size - 8, 1); // dark module
    // Reserve version information areas (version >= 7).
    if (version >= 7) {
      for (var v = 0; v < 6; v++) {
        for (var w = 0; w < 3; w++) {
          set(size - 11 + w, v, 0);
          set(v, size - 11 + w, 0);
        }
      }
    }
    return { size: size, modules: modules, reserved: reserved };
  }

  function placeData(matrix, codewords, version) {
    var size = matrix.size;
    var bits = [];
    codewords.forEach(function (byte) {
      for (var i = 7; i >= 0; i--) bits.push((byte >>> i) & 1);
    });
    for (var r = 0; r < REMAINDER_BITS[version]; r++) bits.push(0);
    var idx = 0;
    var upward = true;
    for (var col = size - 1; col > 0; col -= 2) {
      if (col === 6) col = 5; // skip vertical timing column
      for (var rowStep = 0; rowStep < size; rowStep++) {
        var row = upward ? size - 1 - rowStep : rowStep;
        for (var c = 0; c < 2; c++) {
          var x = col - c;
          if (!matrix.reserved[row][x]) {
            matrix.modules[row][x] = idx < bits.length ? bits[idx++] : 0;
          }
        }
      }
      upward = !upward;
    }
  }

  var MASK_FNS = [
    function (x, y) { return (x + y) % 2 === 0; },
    function (x, y) { return y % 2 === 0; },
    function (x) { return x % 3 === 0; },
    function (x, y) { return (x + y) % 3 === 0; },
    function (x, y) { return (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0; },
    function (x, y) { var p = x * y; return (p % 2) + (p % 3) === 0; },
    function (x, y) { var p = x * y; return ((p % 2) + (p % 3)) % 2 === 0; },
    function (x, y) { return (((x + y) % 2) + ((x * y) % 3)) % 2 === 0; },
  ];

  function applyMask(matrix, mask) {
    var fn = MASK_FNS[mask];
    var out = matrix.modules.map(function (row, y) {
      return row.map(function (value, x) {
        return !matrix.reserved[y][x] && fn(x, y) ? value ^ 1 : value;
      });
    });
    return out;
  }

  function formatBits(mask) {
    // EC level M indicator = 00; 5 data bits, 10 BCH bits, XOR mask.
    var data = mask; // (00 << 3) | mask
    var rem = data;
    for (var i = 0; i < 10; i++) {
      rem = (rem << 1) ^ (((rem >>> 9) & 1) ? 0x537 : 0);
    }
    return (((data << 10) | (rem & 0x3ff)) ^ 0x5412) & 0x7fff;
  }

  function versionBits(version) {
    var rem = version;
    for (var i = 0; i < 12; i++) {
      rem = (rem << 1) ^ (((rem >>> 11) & 1) ? 0x1f25 : 0);
    }
    return ((version << 12) | (rem & 0xfff)) & 0x3ffff;
  }

  function drawFormatAndVersion(modules, size, version, mask) {
    var fmt = formatBits(mask);
    function bit(i) { return (fmt >>> i) & 1; }
    // First copy around the top-left finder.
    var positions1 = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    // Format bits go LSB-first along both copies (bit 0 at (8,0) and
    // at (size-1,8)); placing them MSB-first makes every code
    // unreadable to cameras even though the data modules are right.
    positions1.forEach(function (pos, i) {
      modules[pos[1]][pos[0]] = bit(i);
    });
    // Second copy split along the other two finders.
    for (var i = 0; i < 8; i++) modules[8][size - 1 - i] = bit(i);
    for (var j = 8; j < 15; j++) modules[size - 15 + j][8] = bit(j);
    modules[size - 8][8] = 1; // dark module always dark
    if (version >= 7) {
      var ver = versionBits(version);
      for (var k = 0; k < 18; k++) {
        var value = (ver >>> k) & 1;
        modules[Math.floor(k / 3)][size - 11 + (k % 3)] = value;
        modules[size - 11 + (k % 3)][Math.floor(k / 3)] = value;
      }
    }
  }

  // Penalty scoring (ISO 18004 rules) to pick the best mask.
  function penalty(modules, size) {
    var score = 0;
    var x, y, run, color;
    // Rule 1: runs of >=5 same-color modules in rows/columns.
    for (y = 0; y < size; y++) {
      run = 1; color = modules[y][0];
      for (x = 1; x < size; x++) {
        if (modules[y][x] === color) run++;
        else { if (run >= 5) score += run - 2; run = 1; color = modules[y][x]; }
      }
      if (run >= 5) score += run - 2;
    }
    for (x = 0; x < size; x++) {
      run = 1; color = modules[0][x];
      for (y = 1; y < size; y++) {
        if (modules[y][x] === color) run++;
        else { if (run >= 5) score += run - 2; run = 1; color = modules[y][x]; }
      }
      if (run >= 5) score += run - 2;
    }
    // Rule 2: 2x2 blocks of the same color.
    for (y = 0; y < size - 1; y++) {
      for (x = 0; x < size - 1; x++) {
        var c = modules[y][x];
        if (c === modules[y][x + 1] && c === modules[y + 1][x] && c === modules[y + 1][x + 1]) {
          score += 3;
        }
      }
    }
    // Rule 3: finder-like patterns with 4-module light guard.
    var patterns = [
      [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0],
      [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1],
    ];
    function matchAt(line, start, pattern) {
      for (var i = 0; i < pattern.length; i++) {
        if (line[start + i] !== pattern[i]) return false;
      }
      return true;
    }
    for (y = 0; y < size; y++) {
      for (x = 0; x + 11 <= size; x++) {
        if (matchAt(modules[y], x, patterns[0]) || matchAt(modules[y], x, patterns[1])) score += 40;
      }
    }
    for (x = 0; x < size; x++) {
      var column = modules.map(function (row) { return row[x]; });
      for (y = 0; y + 11 <= size; y++) {
        if (matchAt(column, y, patterns[0]) || matchAt(column, y, patterns[1])) score += 40;
      }
    }
    // Rule 4: dark-module proportion deviation from 50%.
    var dark = 0;
    modules.forEach(function (row) { row.forEach(function (v) { dark += v; }); });
    var percent = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(percent - 50) / 5) * 10;
    return score;
  }

  function matrix(text) {
    var bytes = Array.from(new TextEncoder().encode(text));
    var version = 0;
    for (var v = 1; v <= 10; v++) {
      var headerBits = 4 + (v >= 10 ? 16 : 8);
      if (headerBits + bytes.length * 8 <= dataCapacity(v) * 8) { version = v; break; }
    }
    if (!version) return null;
    var data = encodeDataCodewords(bytes, version);
    var codewords = interleave(data, version);
    var base = buildMatrix(version);
    placeData(base, codewords, version);
    var best = null;
    for (var mask = 0; mask < 8; mask++) {
      var modules = applyMask(base, mask);
      drawFormatAndVersion(modules, base.size, version, mask);
      var score = penalty(modules, base.size);
      if (!best || score < best.score) best = { score: score, modules: modules, mask: mask };
    }
    return { size: base.size, version: version, mask: best.mask, modules: best.modules };
  }

  function draw(canvas, text) {
    var result = matrix(text);
    if (!result || !canvas || !canvas.getContext) return false;
    var quiet = 4;
    var total = result.size + quiet * 2;
    var scale = Math.max(1, Math.floor(canvas.width / total));
    var drawn = scale * total;
    var offset = Math.floor((canvas.width - drawn) / 2);
    var ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#111111';
    for (var y = 0; y < result.size; y++) {
      for (var x = 0; x < result.size; x++) {
        if (result.modules[y][x]) {
          ctx.fillRect(offset + (x + quiet) * scale, offset + (y + quiet) * scale, scale, scale);
        }
      }
    }
    return true;
  }

  window.WarRoomQR = { matrix: matrix, draw: draw };
})();
