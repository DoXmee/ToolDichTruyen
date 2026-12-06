import { describe, expect, it } from 'vitest';
import { PERIOD_GENRE_PROFILE } from '../../src/core/genreProfile';
import { compileChapterScoutPrompt, compileStoryBiblePrompt } from '../../src/core/promptCompilerV2';
import { createEmptyStoryBible } from '../../src/core/storyBible';

describe('promptCompilerV2 module', () => {
  it('compiles a self-sufficient 8-block prompt with mechanically locked names', () => {
    const bible = createEmptyStoryBible('period');
    bible.entities.push(
      {
        id: 'c1',
        category: 'character',
        zh: '顾国强',
        vi: 'Cố Quốc Cường',
        gender: 'male',
        role: 'Cha',
        narrationPronoun: 'ông',
      },
      {
        id: 'c2',
        category: 'character',
        zh: '沈玉兰',
        vi: 'Thẩm Ngọc Lan',
        gender: 'female',
        role: 'Mẹ',
        narrationPronoun: 'bà',
      },
    );

    bible.relations.push({
      id: 'r1',
      from: 'c1',
      to: 'c2',
      type: 'spouses',
      address: {
        aToB: { self: 'anh', call: 'em', tenseSelf: 'tôi', tenseCall: 'bà' },
        bToA: { self: 'em', call: 'anh', tenseSelf: 'tôi', tenseCall: 'ông' },
      },
    });

    const source = '顾国强看着沈玉兰，两人准备去大队和供销社。';
    const compiled = compileStoryBiblePrompt({
      segmentId: 'segment-1',
      segmentIndex: 0,
      totalSegments: 10,
      sourceText: source,
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      sceneState: 'normal',
    });

    // Check Block A
    expect(compiled.fullPrompt).toContain('### KHỐI A: QUY TẮC KỸ THUẬT BẮT BUỘC');
    expect(compiled.fullPrompt).toContain('⟦...⟧ BẮT BUỘC PHẢI GIỮ NGUYÊN');

    // Check Block B
    expect(compiled.fullPrompt).toContain('### KHỐI B: THẺ BỐI CẢNH');
    expect(compiled.fullPrompt).toContain('Cố Quốc Cường (顾国强)');
    expect(compiled.fullPrompt).toContain('Thẩm Ngọc Lan (沈玉兰)');

    // Check Block D
    expect(compiled.fullPrompt).toContain('### KHỐI D: QUY ƯỚC NHÂN VẬT & ĐẠI TỪ DẪN TRUYỆN');
    expect(compiled.fullPrompt).toContain('Đại từ dẫn truyện: "ông"');

    // Check Block E
    expect(compiled.fullPrompt).toContain('### KHỐI E: MẪU XƯNG HÔ THAM KHẢO');
    expect(compiled.fullPrompt).toContain('Cố Quốc Cường -> Thẩm Ngọc Lan: Tự xưng "anh", gọi đối phương "em"');

    // Check Block F (matched glossary terms: 大队, 供销社)
    expect(compiled.fullPrompt).toContain('### KHỐI F: THUẬT NGỮ NIÊN ĐẠI TRONG ĐOẠN');
    expect(compiled.matchedGlossaryTerms.map((t) => t.chinese)).toContain('大队');
    expect(compiled.matchedGlossaryTerms.map((t) => t.chinese)).toContain('供销社');

    // Check Block G (mechanically replaced)
    expect(compiled.lockedSourceText).toBe(
      '⟦Cố Quốc Cường⟧看着⟦Thẩm Ngọc Lan⟧，两人准备去大队和供销社。',
    );
    expect(compiled.fullPrompt).toContain(compiled.lockedSourceText);

    // Check Block H
    expect(compiled.fullPrompt).toContain('<BAN_DICH id="segment-1">');
    expect(compiled.fullPrompt).toContain('<THUC_THE_MOI>');
    expect(compiled.fullPrompt).toContain('TUYỆT ĐỐI KHÔNG ĐƯỢC ĐOÁN MÒ');
  });

  it('injects user custom prompt with highest priority when customPrompt is provided', () => {
    const bible = createEmptyStoryBible('custom');
    const userPrompt = 'Dịch giữ phong cách trinh thám u ám, câu văn ngắn gọn sắc bén.';

    const compiled = compileStoryBiblePrompt({
      segmentId: 'segment-1',
      segmentIndex: 0,
      totalSegments: 1,
      sourceText: '今天天气很好。',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      customPrompt: userPrompt,
    });

    expect(compiled.fullPrompt).toContain('CHỈ ĐẠO VĂN PHONG RIÊNG TỪ NGƯỜI DÙNG (ƯU TIÊN TUÂN THỦ CAO NHẤT)');
    expect(compiled.fullPrompt).toContain(userPrompt);
    expect(compiled.fullPrompt).toContain('⟦...⟧ BẮT BUỘC PHẢI GIỮ NGUYÊN');
    expect(compiled.fullPrompt).toContain('<BAN_DICH id="segment-1">');
    expect(compiled.fullPrompt).not.toContain('Tần Phụ');
  });

  it('supports custom prompts up to 8000 characters and replaces default rules cleanly', () => {
    const bible = createEmptyStoryBible('custom');
    const longPrompt = 'Xưng hô mày tao theo giọng kiếm hiệp cổ trang.'.repeat(150); // ~6750 chars

    const compiled = compileStoryBiblePrompt({
      segmentId: 'segment-long',
      segmentIndex: 0,
      totalSegments: 1,
      sourceText: '今天天气很好。',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      customPrompt: longPrompt,
      maxCharacters: 25_000,
    });

    expect(compiled.fullPrompt).toContain('CHỈ ĐẠO VĂN PHONG RIÊNG TỪ NGƯỜI DÙNG (ƯU TIÊN TUÂN THỦ CAO NHẤT)');
    expect(compiled.fullPrompt).toContain(longPrompt.slice(0, 8000));
    expect(compiled.fullPrompt).toContain('### KHỐI A: QUY TẮC KỸ THUẬT BẮT BUỘC');
    expect(compiled.fullPrompt).toContain('<BAN_DICH id="segment-long">');
  });

  it('preserves 100% of prompt blocks and flags exceedsBudget for source splitting instead of trimming Khối C/D/E/F', () => {
    const bible = createEmptyStoryBible('period');
    // Add 15 characters
    for (let i = 1; i <= 15; i++) {
      bible.entities.push({
        id: `c${i}`,
        category: 'character',
        zh: `人物${i}`,
        vi: `Nhân vật ${i}`,
        gender: i % 2 === 0 ? 'male' : 'female',
      });
    }
    // Only 1 defined relation
    bible.relations.push({
      id: 'rel1',
      from: 'c1',
      to: 'c2',
      type: 'friends',
      address: {
        aToB: { self: 'tôi', call: 'bạn' },
        bToA: { self: 'tôi', call: 'bạn' },
      },
    });

    const sourceText = Array.from({ length: 15 }, (_, i) => `人物${i + 1}`).join(' và ') + ' cùng đi 大队 họp.';
    const compiled = compileStoryBiblePrompt({
      segmentId: 'seg-stress',
      segmentIndex: 0,
      totalSegments: 1,
      sourceText,
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      previousSummary: 'Mạch truyện trước đó vẫn giữ nguyên không bị cắt.',
      maxCharacters: 12_000,
    });

    expect(compiled.exceedsBudget).toBe(true);
    expect(compiled.availableSourceChars).toBeGreaterThanOrEqual(400);
    // Must NEVER drop Khối C, Khối D characters, Khối E, or Khối F
    expect(compiled.fullPrompt).toContain('Mạch truyện trước đó vẫn giữ nguyên không bị cắt.');
    expect(compiled.fullPrompt).toContain('Nhân vật 15');
    expect(compiled.fullPrompt).toContain('### KHỐI E: MẪU XƯNG HÔ THAM KHẢO');
    expect(compiled.fullPrompt).toContain('Nhân vật 1 -> Nhân vật 2');
    expect(compiled.fullPrompt).toContain('### KHỐI F: THUẬT NGỮ NIÊN ĐẠI');
    // Ensure character pairs without relation were NOT generated
    expect(compiled.fullPrompt).not.toContain('Nhân vật 3 -> Nhân vật 4');
  });

  it('sends more than 30 known entities to Chapter Scout and prioritizes matching surnames/names', () => {
    const knownEntities = Array.from({ length: 45 }, (_, idx) => ({
      chinese: `張${idx + 1}號`,
      vietnamese: `Trương ${idx + 1}`,
      gender: 'male',
    }));
    knownEntities[40] = { chinese: '盧海波', vietnamese: 'Lô Hải Ba', gender: 'male' };

    const prompt = compileChapterScoutPrompt({
      segmentId: 'CH50',
      sourceText: '盧副市長和盧海波走進會場。',
      knownEntities,
      surnameRulesText: '盧->Lô, 周->Chu',
    });

    expect(prompt).toContain('(45/45');
    expect(prompt).toContain('盧海波 -> Lô Hải Ba');
    expect(prompt).toContain('BẢNG THỐNG NHẤT HỌ BẮT BUỘC: 盧->Lô, 周->Chu');
  });

  it('compiles streamlined prompt for continuation turn while preserving all core inviolable rules and entities', () => {
    const bible = createEmptyStoryBible('period');
    bible.entities.push({
      id: 'c1',
      category: 'character',
      zh: '顾国强',
      vi: 'Cố Quốc Cường',
      gender: 'male',
      role: 'Cha',
      narrationPronoun: 'ông',
    });

    const fullCompiled = compileStoryBiblePrompt({
      segmentId: 'segment-1',
      segmentIndex: 0,
      totalSegments: 10,
      sourceText: '顾国强在田里干活。',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      isContinuationTurn: false,
    });

    const continuationCompiled = compileStoryBiblePrompt({
      segmentId: 'segment-2',
      segmentIndex: 1,
      totalSegments: 10,
      sourceText: '顾国强在田里干活。',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      isContinuationTurn: true,
    });

    // Continuation prompt should be significantly more compact
    expect(continuationCompiled.characterCount).toBeLessThan(fullCompiled.characterCount);

    // But MUST strictly preserve core rules and entities
    expect(continuationCompiled.fullPrompt).toContain('### KHỐI A: QUY TẮC KỸ THUẬT BẮT BUỘC (MỎ NEO CỐT LÕI)');
    expect(continuationCompiled.fullPrompt).toContain('BẢO TOÀN 100% DANH TỪ TRONG NGOẶC ⟦...⟧');
    expect(continuationCompiled.fullPrompt).toContain('QUY ƯỚC TÊN NGOẠI QUỐC: Tên người ngoại quốc');
    expect(continuationCompiled.fullPrompt).toContain('chữ cái Latinh quốc tế chuẩn duy nhất');
    expect(continuationCompiled.fullPrompt).toContain('QUY CHUẨN XƯNG HÔ THUẦN VIỆT & MẪU XƯNG HÔ THAM KHẢO');
    expect(continuationCompiled.fullPrompt).toContain('MẪU XƯNG HÔ THAM KHẢO TỪ CÁC PHÂN CẢNH TRƯỚC');
    expect(continuationCompiled.fullPrompt).toContain('TUYỆT ĐỐI CẤM giữ nguyên âm Hán-Việt thô');
    expect(continuationCompiled.fullPrompt).not.toContain('Mẹ Kha Tiểu Hoa BẮT BUỘC');
    expect(continuationCompiled.fullPrompt).toContain('Cố Quốc Cường');
    expect(continuationCompiled.fullPrompt).toContain('<BAN_DICH id="segment-2">');
    expect(continuationCompiled.fullPrompt).toContain('<THUC_THE_MOI>');
  });

  it('correctly formats foreign character with Latin name and pet-name aliases in Block D and enforces Block H Latin instruction', () => {
    const bible = createEmptyStoryBible('period');
    bible.entities.push({
      id: 'f1',
      category: 'character',
      zh: '耶莲娜',
      vi: 'Jelina',
      gender: 'female',
      role: 'Bạn học người Nga của Thư Thư',
      aliases: [{ zh: '耶莲卡' }],
    });

    const compiled = compileStoryBiblePrompt({
      segmentId: 'segment-foreign',
      segmentIndex: 0,
      totalSegments: 5,
      sourceText: '耶莲卡笑着对舒舒说：“你好！”',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
    });

    // Block D should recognize the character through alias and output standard Latin name + alias
    expect(compiled.fullPrompt).toContain('### KHỐI D: QUY ƯỚC NHÂN VẬT & ĐẠI TỪ DẪN TRUYỆN');
    expect(compiled.fullPrompt).toContain('- 耶莲娜 -> Jelina [Bí danh/tên gọi khác: 耶莲卡] (Nữ | Vai vế: Bạn học người Nga của Thư Thư)');

    // Block H should explicitly instruct Latin name for foreign characters
    expect(compiled.fullPrompt).toContain('ĐỐI VỚI NHÂN VẬT NGOẠI QUỐC (Phương Tây, Liên Xô/Nga...): BẮT BUỘC ĐIỀN TÊN CHỮ CÁI LATINH QUỐC TẾ CHUẨN DUY NHẤT');
    expect(compiled.fullPrompt).toContain('TUYỆT ĐỐI KHÔNG dùng âm Hán Việt (như Ái Na, Ca Lệ Giai, Giê-lin-ca)');
  });

  it('instructs extraction of unbracketed shortened given names and nicknames in Block H', () => {
    const bible = createEmptyStoryBible('period');
    bible.entities.push({
      id: 'c1',
      category: 'character',
      zh: '吴秀丽',
      vi: 'Ngô Tú Lệ',
      gender: 'female',
      role: 'Chủ tiệm may',
    });

    const compiled = compileStoryBiblePrompt({
      segmentId: 'segment-nicknames',
      segmentIndex: 0,
      totalSegments: 1,
      sourceText: '秀丽和刚子一起回村收米。',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
    });

    expect(compiled.fullPrompt).toContain('TÊN GỌI RÚT GỌN (BỎ HỌ) VÀ BIỆT DANH / TÊN THÂN MẬT CỐ ĐỊNH CHƯA KHÓA BẰNG ⟦ ⟧');
    expect(compiled.fullPrompt).toContain('"秀麗" -> "Tú Lệ"');
    expect(compiled.fullPrompt).toContain('"剛子" -> "Cương Tử"');
    expect(compiled.fullPrompt).toContain('"安然" -> "An Nhiên"');
  });

  it('enforces family father term "bố" and bans "cha" in Block A and Continuation Block A', () => {
    const bible = createEmptyStoryBible('period');
    const initial = compileStoryBiblePrompt({
      segmentId: 'seg-1',
      segmentIndex: 0,
      totalSegments: 2,
      sourceText: '秦父走过来。',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
    });
    expect(initial.fullPrompt).toContain('Cha/Bố: 爸 / 爸爸 / 父亲 / [Họ]+父: BẮT BUỘC dùng từ "bố"');
    expect(initial.fullPrompt).toContain('TUYỆT ĐỐI CẤM dùng "cha"');

    const continuation = compileStoryBiblePrompt({
      segmentId: 'seg-2',
      segmentIndex: 1,
      totalSegments: 2,
      sourceText: '秦父接着说。',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      isContinuationTurn: true,
    });
    expect(continuation.fullPrompt).toContain('XƯNG HÔ GIA ĐÌNH (BỐ/MẸ): Danh xưng người cha');
    expect(continuation.fullPrompt).toContain('LUÔN dùng từ "bố"');
    expect(continuation.fullPrompt).toContain('TUYỆT ĐỐI KHÔNG dùng "cha"');
  });

  it('displays both short form and parent full name in Block D, expires old surnames via validTo, preserves Block C continuity, and matches Simp/Trad glossary', () => {
    const bible = createEmptyStoryBible('period');
    bible.entities.push(
      {
        id: 'c1',
        category: 'character',
        zh: '陆时淮',
        vi: 'Lục Thời Hoài',
        gender: 'male',
        role: 'Nam chính',
        aliases: [{ zh: '时淮', viDisplay: 'Thời Hoài', parentVi: 'Lục Thời Hoài' }],
      },
      {
        id: 'c2',
        category: 'character',
        zh: '韩心妍',
        vi: 'Hàn Tâm Nghiên',
        gender: 'female',
        role: 'Nữ chính',
        aliases: [
          { zh: '郁心妍', viDisplay: 'Úc Tâm Nghiên', parentVi: 'Úc Tâm Nghiên', validTo: 337 },
        ],
      },
    );

    const compiled = compileStoryBiblePrompt({
      segmentId: 'V3-CH338',
      segmentIndex: 337,
      totalSegments: 400,
      currentChapter: 338,
      sourceText: '时淮看着韩心妍，想起从前的郁心妍，旁边還有老師和爺爺，兩人說起廠裡的經理。',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      previousSummary: 'Hàn Tâm Nghiên vừa nhận lại thân phận ở chương 337.',
      previousSegmentTailVi: 'Cô khẽ hít sâu một hơi rồi bước qua ngưỡng cửa.',
    });

    // Parent full name shown alongside shortened form
    expect(compiled.fullPrompt).toContain('时淮 -> Thời Hoài (tên đầy đủ: Lục Thời Hoài)');
    // Active surname locked, expired surname NOT locked (nor substring-corrupted) and warned as old name
    expect(compiled.lockedSourceText).toContain('⟦Hàn Tâm Nghiên⟧');
    expect(compiled.lockedSourceText).not.toContain('⟦Úc Tâm Nghiên⟧');
    expect(compiled.lockedSourceText).toContain('从前的郁心妍');
    expect(compiled.fullPrompt).toContain('Tên cũ: 郁心妍 -> Úc Tâm Nghiên');
    // Block C continuity
    expect(compiled.fullPrompt).toContain('Hàn Tâm Nghiên vừa nhận lại thân phận ở chương 337.');
    expect(compiled.fullPrompt).toContain('Cô khẽ hít sâu một hơi rồi bước qua ngưỡng cửa.');
    // Expanded Simp/Trad Period Glossary
    expect(compiled.fullPrompt).toContain('老师 -> giáo viên / thầy / cô');
    expect(compiled.fullPrompt).toContain('爷爷 -> ông nội');
    expect(compiled.fullPrompt).toContain('经理 -> giám đốc / quản lý');
  });

  it('exposes overheadChars and lockedExpansionRatio accounting for bracketed name expansion without cutting Khối A-H', () => {
    const bible = createEmptyStoryBible('period');
    bible.entities.push({
      id: 'c1',
      category: 'character',
      zh: '顾国强',
      vi: 'Cố Quốc Cường',
      gender: 'male',
    });
    const compiled = compileStoryBiblePrompt({
      segmentId: 'seg-expansion',
      segmentIndex: 0,
      totalSegments: 1,
      sourceText: '顾国强'.repeat(200),
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      customPrompt: 'Giữ nguyên văn phong cổ điển thuần Việt.',
      executionMode: 'web',
      aiProvider: 'chatgpt',
      skipEntityExtraction: true,
    });

    expect(compiled.lockedExpansionRatio).toBeGreaterThan(2.5);
    expect(compiled.overheadChars).toBeGreaterThan(1200);
    expect(compiled.fullPrompt).toContain('### KHỐI A: QUY TẮC KỸ THUẬT BẮT BUỘC');
    expect(compiled.fullPrompt).toContain('Giữ nguyên văn phong cổ điển thuần Việt.');
    expect(compiled.fullPrompt).toContain('⟦Cố Quốc Cường⟧');
  });

  it('compacts duplicated long relation descriptions in Block E and aligns example chapter number with currentChapter', () => {
    const bible = createEmptyStoryBible('period');
    bible.entities.push(
      { id: 'c1', category: 'character', zh: '林清月', vi: 'Lâm Thanh Nguyệt', gender: 'female' },
      { id: 'c2', category: 'character', zh: '傅行舟', vi: 'Phó Hành Chu', gender: 'male' },
    );
    const verboseFact =
      'Quan hệ quen biết thân thiết, Phó Hành Chu là người đàn ông lớn tuổi hơn được Lâm Thanh Nguyệt kính trọng và gọi thân mật như anh trai trong gia đình.';
    bible.relations.push({
      id: 'c1-c2',
      from: 'c1',
      to: 'c2',
      type: verboseFact,
      samples: ['em - anh Phó', 'anh - Thanh Nguyệt'],
      address: {
        aToB: { self: 'em', call: 'anh Phó' },
        bToA: { self: 'anh', call: 'Thanh Nguyệt' },
      },
    });

    const compiled = compileStoryBiblePrompt({
      segmentId: 'V3-CH248',
      segmentIndex: 363,
      totalSegments: 643,
      currentChapter: 248,
      sourceText: 'Chương 248: 讓人震驚\n\n林清月 nhìn Phó 傅行舟 cười nói.',
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      executionMode: 'web',
      aiProvider: 'chatgpt',
      skipEntityExtraction: true,
    });

    expect(compiled.fullPrompt).toContain('ví dụ "Chương 248: ..."');
    expect(compiled.fullPrompt).not.toContain('ví dụ "Chương 364: ..."');
    expect(compiled.fullPrompt).toContain('Lâm Thanh Nguyệt -> Phó Hành Chu: Tự xưng "em", gọi đối phương "anh Phó"');
    expect(compiled.fullPrompt).toContain('Phó Hành Chu -> Lâm Thanh Nguyệt: Tự xưng "anh", gọi đối phương "Thanh Nguyệt"');
    expect(compiled.fullPrompt).not.toContain(verboseFact);
  });

  it('enforces family mother rule "mẫu -> mẹ" in both Block A and Continuation Block A and supports ultra-compact multi-turn anchor mode', () => {
    const bible = createEmptyStoryBible('period');
    const longRoleBio =
      'Quân nhân, Đoàn trưởng; chồng về sau của Lâm Thanh Nguyệt; cháu trai của Phó lão thái thái và Phó lão gia tử; con trai của Mạnh Tuệ Liên và Phó Chung Sơn.';
    bible.entities.push({
      id: 'c1',
      category: 'character',
      zh: '傅行舟',
      vi: 'Phó Hành Chu',
      gender: 'male',
      role: longRoleBio,
    });

    const source = 'Chương 249: 母親\n傅行舟 nhìn 母親 cười nói.';
    const turn1 = compileStoryBiblePrompt({
      segmentId: 'V3-CH249',
      segmentIndex: 10,
      totalSegments: 50,
      currentChapter: 249,
      sourceText: source,
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      executionMode: 'web',
      aiProvider: 'chatgpt',
      skipEntityExtraction: true,
      surnameRulesText: '周->Chu',
    });

    expect(turn1.fullPrompt).toContain('LUÔN dùng từ "mẹ"');
    expect(turn1.fullPrompt).toContain('TUYỆT ĐỐI KHÔNG dùng "má" hay âm Hán-Việt "Mẫu"');
    // Role over 95 chars is trimmed cleanly at sentence/clause boundary
    expect(turn1.fullPrompt).not.toContain(longRoleBio);
    expect(turn1.fullPrompt).toContain('Vai vế: Quân nhân, Đoàn trưởng; chồng về sau của Lâm Thanh Nguyệt');
    // Web continuation omits duplicate Block B present-names list (Block D already carries full entities)
    expect(turn1.fullPrompt).not.toContain('Nhân vật trong đoạn:');

    const turn2 = compileStoryBiblePrompt({
      segmentId: 'V3-CH249-B2',
      segmentIndex: 10,
      totalSegments: 50,
      currentChapter: 249,
      sourceText: source,
      bible,
      genreProfile: PERIOD_GENRE_PROFILE,
      executionMode: 'web',
      aiProvider: 'chatgpt',
      skipEntityExtraction: true,
      compactContinuationTurn: true,
      surnameRulesText: '周->Chu',
    });

    expect(turn2.characterCount).toBeLessThan(turn1.characterCount - 1200);
    expect(turn2.fullPrompt).toContain('### KHỐI A: MỎ NEO NHẮC LẠI');
    expect(turn2.fullPrompt).toContain('xưng hô "bố"/"mẹ"');
    expect(turn2.fullPrompt).toContain('BẢNG HỌ: 周->Chu');
    expect(turn2.fullPrompt).toContain('Chương 249:');
    expect(turn2.fullPrompt).toContain('⟦Phó Hành Chu⟧');
  });
});
