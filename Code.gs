/**
 * Trắc nghiệm theo nhịp độ — máy chủ Google Apps Script
 * =====================================================
 * Cách triển khai: xem HUONG-DAN.txt đi kèm.
 * Tóm tắt: dán toàn bộ tệp này vào một dự án Apps Script, triển khai
 * Web app (Execute as: Me, Who has access: Anyone), sao chép địa chỉ
 * /exec dán vào trang web (mục Cài đặt máy chủ ở trang chủ).
 *
 * Dữ liệu: lần chạy đầu tiên hệ thống tự tạo bảng tính
 * "Trắc nghiệm theo nhịp độ - Dữ liệu" trong Drive của giáo viên,
 * gồm các trang Phong / HocSinh / TraLoi / KetQua.
 *
 * Trạng thái phòng: ảnh chụp JSON trong CacheService (tối đa 6 giờ)
 * để học sinh hỏi trạng thái nhanh; đồng thời ghi xuống trang Phong
 * mỗi khi tạo phòng / điều khiển / kết thúc, mất cache thì dựng lại
 * từ trang tính. Mọi thao tác ghi đều qua LockService.
 */

var SS_TITLE = "Trắc nghiệm theo nhịp độ - Dữ liệu";
var CACHE_TTL = 21600; // 6 giờ (giây)
var CHUNK = 45000;     // giới hạn 50.000 kí tự mỗi ô trang tính

var SHEET_HEADERS = {
  Phong: ["roomCode", "title", "status", "currentQ", "teacherKey", "createdAt", "updatedAt", "snapshotJSON"],
  HocSinh: ["roomCode", "playerId", "name", "className", "avatar", "joinedAt", "leaveCount"],
  TraLoi: ["roomCode", "playerId", "name", "className", "qIndex", "type", "choice", "points", "responseMs", "answeredAt"],
  KetQua: ["roomCode", "title", "playerId", "name", "className", "score", "score10", "totalQ", "leaveCount", "finishedAt"]
};

/* ---------------- Điểm vào HTTP ---------------- */

function doGet(e) {
  try {
    var action = (e && e.parameter && e.parameter.action) || "";
    if (action === "ping") return jsonOut_({ ok: true, message: "ready" });
    if (action === "state") {
      return jsonOut_({ ok: true, state: studentState_(e.parameter.room, e.parameter.playerId) });
    }
    if (action === "teacherState") {
      return jsonOut_({ ok: true, state: teacherState_(e.parameter.room, e.parameter.key) });
    }
    return jsonOut_({ ok: false, error: "Hành động không hợp lệ: " + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message || err) });
  }
}

function doPost(e) {
  try {
    var body = {};
    if (e && e.postData && e.postData.contents) body = JSON.parse(e.postData.contents);
    var action = body.action || "";
    if (action === "createRoom") return jsonOut_(createRoom_(body));
    if (action === "join") return jsonOut_(joinRoom_(body));
    if (action === "answer") return jsonOut_(answer_(body));
    if (action === "leave") return jsonOut_(leave_(body));
    if (action === "control") return jsonOut_(control_(body));
    return jsonOut_({ ok: false, error: "Hành động không hợp lệ: " + action });
  } catch (err) {
    return jsonOut_({ ok: false, error: String(err && err.message || err) });
  }
}

function jsonOut_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/* ---------------- Bảng tính dữ liệu ---------------- */

function getSpreadsheet_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty("SS_ID");
  var ss = null;
  if (id) {
    try { ss = SpreadsheetApp.openById(id); } catch (err) { ss = null; }
  }
  if (!ss) {
    ss = SpreadsheetApp.create(SS_TITLE);
    props.setProperty("SS_ID", ss.getId());
  }
  ensureSheets_(ss);
  return ss;
}

function ensureSheets_(ss) {
  Object.keys(SHEET_HEADERS).forEach(function (name) {
    var sheet = ss.getSheetByName(name);
    if (!sheet) sheet = ss.insertSheet(name);
    if (sheet.getLastRow() === 0) {
      sheet.getRange(1, 1, 1, SHEET_HEADERS[name].length).setValues([SHEET_HEADERS[name]]);
      sheet.setFrozenRows(1);
    }
  });
  var first = ss.getSheets()[0];
  if (first && first.getName() === "Sheet1" && ss.getSheets().length > 1) {
    try { ss.deleteSheet(first); } catch (err) { /* giữ nguyên nếu không xoá được */ }
  }
}

/* ---------------- Lưu / đọc trạng thái phòng ---------------- */

function cacheKey_(code) { return "room_" + code; }

function saveRoom_(room, writeSheet) {
  room.updatedAt = new Date().toISOString();
  var json = JSON.stringify(room);
  if (json.length < 95000) { // giới hạn CacheService 100 KB mỗi giá trị
    CacheService.getScriptCache().put(cacheKey_(room.code), json, CACHE_TTL);
  }
  if (writeSheet) writeRoomToSheet_(room, json);
}

function loadRoom_(code) {
  code = String(code || "").trim();
  if (!/^\d{6}$/.test(code)) throw new Error("Mã phòng không hợp lệ.");
  var cached = CacheService.getScriptCache().get(cacheKey_(code));
  if (cached) {
    try { return JSON.parse(cached); } catch (err) { /* dựng lại từ trang tính */ }
  }
  var room = readRoomFromSheet_(code);
  if (!room) throw new Error("Không tìm thấy phòng " + code + ". Em kiểm tra lại mã phòng nhé.");
  var json = JSON.stringify(room);
  if (json.length < 95000) {
    CacheService.getScriptCache().put(cacheKey_(code), json, CACHE_TTL);
  }
  return room;
}

function writeRoomToSheet_(room, json) {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName("Phong");
  var chunks = [];
  for (var i = 0; i < json.length; i += CHUNK) chunks.push(json.substring(i, i + CHUNK));
  var row = [room.code, room.title, room.status, room.currentQ, room.teacherKey,
             room.createdAt, room.updatedAt].concat(chunks);
  var rowIndex = findRoomRow_(sheet, room.code);
  if (rowIndex > 0) {
    var oldCols = sheet.getLastColumn();
    if (oldCols > row.length) {
      sheet.getRange(rowIndex, row.length + 1, 1, oldCols - row.length).clearContent();
    }
    sheet.getRange(rowIndex, 1, 1, row.length).setValues([row]);
  } else {
    sheet.appendRow(row);
  }
}

function findRoomRow_(sheet, code) {
  var last = sheet.getLastRow();
  if (last < 2) return -1;
  var codes = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < codes.length; i++) {
    if (String(codes[i][0]) === String(code)) return i + 2;
  }
  return -1;
}

function readRoomFromSheet_(code) {
  var ss = getSpreadsheet_();
  var sheet = ss.getSheetByName("Phong");
  var rowIndex = findRoomRow_(sheet, code);
  if (rowIndex < 0) return null;
  var cols = sheet.getLastColumn();
  var values = sheet.getRange(rowIndex, 1, 1, cols).getValues()[0];
  var json = values.slice(7).join("");
  if (!json) return null;
  try { return JSON.parse(json); } catch (err) { return null; }
}

function withLock_(fn) {
  var lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try { return fn(); } finally { lock.releaseLock(); }
}

/* ---------------- Chấm điểm ---------------- */

function scoreAnswer_(question, choice) {
  if (choice === null || choice === undefined) return 0;
  if (question.type === "tf") {
    if (!Array.isArray(choice)) return 0;
    var pts = 0;
    for (var i = 0; i < 4; i++) if (choice[i] === question.answers[i]) pts += 0.25;
    return pts;
  }
  return choice === question.correct ? 1 : 0;
}

function playerList_(room) {
  return Object.keys(room.players).map(function (id) {
    var p = room.players[id];
    var answers = [];
    var score = 0;
    room.questions.forEach(function (q, i) {
      var a = p.answers[String(i)];
      if (a) {
        var pts = scoreAnswer_(q, a.choice);
        answers[i] = { choice: a.choice, points: pts, responseMs: a.responseMs || null };
        score += pts;
      }
    });
    var current = p.answers[String(room.currentQ)];
    return {
      playerId: p.playerId, name: p.name, className: p.className, avatar: p.avatar,
      leaveCount: p.leaveCount || 0,
      answered: !!(current && current.choice !== null && current.choice !== undefined),
      answers: answers,
      score: Math.round(score * 100) / 100,
      score10: room.questions.length ? Math.round((score / room.questions.length) * 100) / 10 : 0
    };
  });
}

function leaderboard_(room) {
  return playerList_(room).sort(function (a, b) {
    return b.score - a.score || String(a.name).localeCompare(String(b.name), "vi");
  });
}

/* ---------------- Các hành động ---------------- */

function createRoom_(body) {
  var title = String(body.title || "").trim();
  var questions = body.questions;
  if (!title) throw new Error("Bài chưa có tên.");
  if (!Array.isArray(questions) || !questions.length) throw new Error("Bài chưa có câu hỏi.");
  if (questions.length > 100) throw new Error("Bài tối đa 100 câu.");
  var timePerQuestion = Math.max(0, Math.min(600, parseInt(body.timePerQuestion, 10) || 0));
  return withLock_(function () {
    getSpreadsheet_(); // tạo bảng tính dữ liệu ngay lần đầu
    var code = "";
    for (var attempt = 0; attempt < 50; attempt++) {
      code = String(Math.floor(100000 + Math.random() * 900000));
      var existing = null;
      try { existing = loadRoom_(code); } catch (err) { existing = null; }
      if (!existing || existing.status === "finished") break;
      code = "";
    }
    if (!code) throw new Error("Không tạo được mã phòng trống, cô thử lại nhé.");
    var room = {
      code: code,
      title: title,
      teacherKey: Utilities.getUuid(),
      status: "lobby",
      currentQ: 0,
      timePerQuestion: timePerQuestion,
      questions: questions,
      players: {},
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      questionStartedAt: null,
      deadlineTs: null,
      resultsWritten: false
    };
    saveRoom_(room, true);
    return { ok: true, roomCode: code, teacherKey: room.teacherKey };
  });
}

function joinRoom_(body) {
  var name = String(body.name || "").trim().slice(0, 60);
  var className = String(body.className || "").trim().slice(0, 30);
  var avatar = String(body.avatar || "🐶").slice(0, 8);
  if (!name) throw new Error("Em nhập họ và tên nhé.");
  return withLock_(function () {
    var room = loadRoom_(body.room);
    if (room.status === "finished") throw new Error("Phòng này đã kết thúc.");
    if (Object.keys(room.players).length >= 80) throw new Error("Phòng đã đủ học sinh.");
    var playerId = Utilities.getUuid();
    room.players[playerId] = {
      playerId: playerId, name: name, className: className, avatar: avatar,
      joinedAt: new Date().toISOString(), leaveCount: 0, answers: {}
    };
    saveRoom_(room, false);
    var ss = getSpreadsheet_();
    ss.getSheetByName("HocSinh").appendRow(
      [room.code, playerId, name, className, avatar, room.players[playerId].joinedAt, 0]);
    return { ok: true, playerId: playerId };
  });
}

function answer_(body) {
  return withLock_(function () {
    var room = loadRoom_(body.room);
    var player = room.players[body.playerId];
    if (!player) throw new Error("Không tìm thấy học sinh trong phòng. Em vào lại phòng nhé.");
    if (room.status !== "playing") throw new Error("Giáo viên đã chốt đáp án câu này.");
    var qIndex = parseInt(body.qIndex, 10);
    if (qIndex !== room.currentQ) throw new Error("Câu hỏi đã chuyển, em chờ câu hiện tại nhé.");
    var q = room.questions[qIndex];
    var choice = body.choice;
    if (q.type === "tf") {
      if (!Array.isArray(choice) || choice.length !== 4 ||
          choice.some(function (v) { return typeof v !== "boolean"; })) {
        throw new Error("Câu Đúng/Sai cần chọn đủ 4 ý.");
      }
    } else {
      choice = parseInt(choice, 10);
      if (isNaN(choice) || choice < 0 || choice > 3) throw new Error("Đáp án không hợp lệ.");
    }
    var existing = player.answers[String(qIndex)];
    player.answers[String(qIndex)] = {
      choice: choice,
      answeredAt: new Date().toISOString(),
      responseMs: existing && existing.responseMs
        ? existing.responseMs
        : (room.questionStartedAt ? Date.now() - room.questionStartedAt : null)
    };
    saveRoom_(room, false);
    return { ok: true };
  });
}

function leave_(body) {
  return withLock_(function () {
    var room = loadRoom_(body.room);
    var player = room.players[body.playerId];
    if (!player) return { ok: true };
    player.leaveCount = (player.leaveCount || 0) + 1;
    saveRoom_(room, false);
    return { ok: true };
  });
}

function control_(body) {
  return withLock_(function () {
    var room = loadRoom_(body.room);
    if (String(body.key || "") !== room.teacherKey) throw new Error("Khóa giáo viên không đúng.");
    var cmd = String(body.cmd || "");
    if (cmd === "start") {
      room.status = "playing";
      room.currentQ = 0;
      startQuestion_(room);
    } else if (cmd === "reveal") {
      if (room.status === "playing") {
        room.status = "revealed";
        room.deadlineTs = null;
      }
    } else if (cmd === "next") {
      if (room.currentQ < room.questions.length - 1) {
        room.currentQ++;
        room.status = "playing";
        startQuestion_(room);
      }
    } else if (cmd === "finish") {
      room.status = "finished";
      room.deadlineTs = null;
      if (!room.resultsWritten) {
        writeResults_(room);
        room.resultsWritten = true;
      }
    } else {
      throw new Error("Lệnh điều khiển không hợp lệ: " + cmd);
    }
    saveRoom_(room, true);
    return { ok: true, state: teacherStateOf_(room) };
  });
}

function startQuestion_(room) {
  room.questionStartedAt = Date.now();
  room.deadlineTs = room.timePerQuestion
    ? room.questionStartedAt + room.timePerQuestion * 1000
    : null;
}

function writeResults_(room) {
  var ss = getSpreadsheet_();
  var finishedAt = new Date().toISOString();
  var board = leaderboard_(room);
  var ketQuaRows = board.map(function (p) {
    return [room.code, room.title, p.playerId, p.name, p.className,
            p.score, p.score10, room.questions.length, p.leaveCount, finishedAt];
  });
  if (ketQuaRows.length) {
    var kq = ss.getSheetByName("KetQua");
    kq.getRange(kq.getLastRow() + 1, 1, ketQuaRows.length, ketQuaRows[0].length)
      .setValues(ketQuaRows);
  }
  var traLoiRows = [];
  board.forEach(function (p) {
    room.questions.forEach(function (q, i) {
      var a = p.answers[i];
      traLoiRows.push([
        room.code, p.playerId, p.name, p.className, i + 1, q.type,
        a ? JSON.stringify(a.choice) : "",
        a ? a.points : 0,
        a && a.responseMs ? a.responseMs : "",
        finishedAt
      ]);
    });
  });
  if (traLoiRows.length) {
    var tl = ss.getSheetByName("TraLoi");
    tl.getRange(tl.getLastRow() + 1, 1, traLoiRows.length, traLoiRows[0].length)
      .setValues(traLoiRows);
  }
}

/* ---------------- Trạng thái gửi về ---------------- */

function teacherState_(code, key) {
  var room = loadRoom_(code);
  if (String(key || "") !== room.teacherKey) throw new Error("Khóa giáo viên không đúng.");
  return teacherStateOf_(room);
}

function teacherStateOf_(room) {
  var players = playerList_(room);
  var q = room.questions[room.currentQ];
  var stats = null;
  if (q) {
    if (q.type === "tf") {
      stats = q.statements.map(function (s, j) {
        var dung = 0, sai = 0;
        players.forEach(function (p) {
          var a = p.answers[room.currentQ];
          var v = a && Array.isArray(a.choice) ? a.choice[j] : null;
          if (v === true) dung++; else if (v === false) sai++;
        });
        return { dung: dung, sai: sai, correctIsDung: q.answers[j] };
      });
    } else {
      stats = [0, 0, 0, 0];
      players.forEach(function (p) {
        var a = p.answers[room.currentQ];
        if (a && typeof a.choice === "number") stats[a.choice]++;
      });
    }
  }
  return {
    status: room.status,
    title: room.title,
    currentQ: room.currentQ,
    totalQ: room.questions.length,
    question: q || null,
    stats: stats,
    answeredCount: players.filter(function (p) { return p.answered; }).length,
    playerCount: players.length,
    deadlineTs: room.deadlineTs,
    players: players,
    leaderboard: leaderboard_(room)
  };
}

function studentState_(code, playerId) {
  var room = loadRoom_(code);
  var players = playerList_(room);
  var me = room.players[playerId];
  var state = {
    status: room.status,
    title: room.title,
    currentQ: room.currentQ,
    totalQ: room.questions.length,
    answeredCount: players.filter(function (p) { return p.answered; }).length,
    playerCount: players.length,
    deadlineTs: room.deadlineTs
  };
  if (room.status === "playing" || room.status === "revealed") {
    var q = room.questions[room.currentQ];
    var revealed = room.status === "revealed";
    /* Trước khi chốt: TUYỆT ĐỐI không gửi đáp án đúng xuống máy học sinh. */
    var safeQ = q.type === "tf"
      ? { type: "tf", text: q.text, statements: q.statements }
      : { type: "mcq", text: q.text, options: q.options };
    if (revealed) {
      if (q.type === "tf") safeQ.answers = q.answers;
      else safeQ.correct = q.correct;
      safeQ.explanation = q.explanation || "";
    }
    state.question = safeQ;
    var mine = me ? me.answers[String(room.currentQ)] : null;
    state.myAnswer = mine ? mine.choice : null;
    state.myPoints = revealed ? scoreAnswer_(q, mine ? mine.choice : null) : null;
  }
  if (room.status === "finished") {
    state.leaderboard = leaderboard_(room).map(function (p) {
      return { playerId: p.playerId, name: p.name, className: p.className,
               avatar: p.avatar, score: p.score, score10: p.score10 };
    });
  }
  return state;
}
