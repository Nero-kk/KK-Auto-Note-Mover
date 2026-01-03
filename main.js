"use strict";

var obsidian = require("obsidian");

// --- KK-Auto Note Mover 설정 기본값 ---
const DEFAULT_SETTINGS = {
  trigger_auto_manual: "Automatic",
  use_regex_to_check_for_tags: false,
  statusBar_trigger_indicator: true,
  folder_tag_pattern: [],
  use_regex_to_check_for_excluded_folder: false,
  excluded_folder: [],
  excluded_tags: "",
  auto_create_folder: true,
  dry_run_mode: false,
  last_move_record: null,
  calendar_date_format: "YYYY-MM-DD(ddd)",
  calendar_note_location: "Calendar/Note",
};

// --- 메인 플러그인 클래스 ---
class KKAutoNoteMover extends obsidian.Plugin {
  async onload() {
    await this.loadSettings();

    // 상태 표시줄 아이콘 설정 ([A] 또는 [M])
    this.setStatusBarIndicator();

    // 명령어 등록 (일괄 정리 및 Undo)
    this.registerCommands();

    // 파일 변경 이벤트 감지
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => this.fileCheck(file))
      );
      this.registerEvent(
        this.app.metadataCache.on("changed", (file) => this.fileCheck(file))
      );
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) =>
          this.fileCheck(file, oldPath)
        )
      );
    });

    // 설정 탭 등록
    this.addSettingTab(new KKAutoNoteMoverSettingTab(this.app, this));

    console.log("KK-Auto Note Mover loaded. Author: Nero-kk");
  }

  // --- 핵심 로직: 파일 체크 및 이동 분기 ---
  async fileCheck(file, oldPath, caller) {
    if (this.settings.trigger_auto_manual !== "Automatic" && caller !== "cmd")
      return;
    if (!(file instanceof obsidian.TFile)) return;

    // 이동 중인 파일의 중복 체크 방지
    if (
      oldPath &&
      oldPath.split("/").pop() === file.basename + "." + file.extension
    )
      return;

    // [순위 1] 캘린더 전용 정리 로직 (우선순위 최상위)
    const isCalendarProcessed = await this.handleCalendarNote(file);
    if (isCalendarProcessed) return;

    // [순위 2] 제외 태그 체크
    const fileCache = this.app.metadataCache.getFileCache(file);
    const cacheTags = obsidian.getAllTags(fileCache) || [];
    if (this.settings.excluded_tags) {
      const exTags = this.settings.excluded_tags
        .split(",")
        .map((t) => t.trim());
      if (cacheTags.some((tag) => exTags.includes(tag))) return;
    }

    // [순위 3] 제외 폴더 체크 (하위 폴더 포함 버그 수정본)
    if (this.isExcludedFolder(file)) return;

    // [순위 4] 일반 이동 규칙 매칭
    await this.processGeneralRules(file, cacheTags);
  }

  // --- 캘린더 전용 로직 (사용자 지정 날짜 형식 및 위치 기반) ---
  async handleCalendarNote(file) {
    const configLocation = obsidian.normalizePath(
      this.settings.calendar_note_location
    );
    const currentParent = file.parent.path;

    if (currentParent !== configLocation) return false;

    const fileDate = window.moment(
      file.basename,
      this.settings.calendar_date_format,
      true
    );
    if (!fileDate.isValid()) return false;

    const monthFolder = fileDate.format("YYYY-MM");
    const targetFolderPath = obsidian.normalizePath(
      `${configLocation}/${monthFolder}`
    );

    await this.safeFileMove(file, targetFolderPath, `[캘린더 정리]`);
    return true;
  }

  // --- 일반 규칙 로직 ---
  async processGeneralRules(file, cacheTags) {
    const rules = this.settings.folder_tag_pattern;
    for (const rule of rules) {
      let isMatch = false;
      if (rule.tag && cacheTags.includes(rule.tag)) isMatch = true;
      else if (rule.pattern && new RegExp(rule.pattern).test(file.basename))
        isMatch = true;

      if (isMatch && rule.folder) {
        const parsedFolder = this.parseDynamicPath(rule.folder);
        await this.safeFileMove(file, parsedFolder, `[일반 규칙]`);
        break;
      }
    }
  }

  // --- 안전한 파일 이동 실행 (Undo 기록, 폴더 자동 생성, Dry Run) ---
  async safeFileMove(file, targetFolder, reasonPrefix) {
    const newPath = obsidian.normalizePath(
      `${targetFolder}/${file.basename}.${file.extension}`
    );
    if (file.path === newPath) return;

    if (this.settings.dry_run_mode) {
      new obsidian.Notice(
        `[미리보기] ${reasonPrefix}\n${file.path}\n→ ${newPath}`
      );
      return;
    }

    const folderExists = this.app.vault.getAbstractFileByPath(targetFolder);
    if (!folderExists && this.settings.auto_create_folder) {
      await this.app.vault.createFolder(targetFolder);
      new obsidian.Notice(
        `${
          targetFolder.split("/").slice(0, -1).join("/") || "Root"
        }/ 하위 폴더로 "${targetFolder.split("/").pop()}" 폴더를 생성했습니다.`
      );
    }

    try {
      this.settings.last_move_record = { from: file.path, to: newPath };
      await this.saveSettings();
      await this.app.fileManager.renameFile(file, newPath);
      new obsidian.Notice(
        `${file.basename} 노트를 "${targetFolder}"로 이동했습니다.`
      );
    } catch (e) {
      new obsidian.Notice(`[KK] 이동 실패: ${file.basename}`);
    }
  }

  // --- 유틸리티 함수 ---
  isExcludedFolder(file) {
    const currentPath = file.parent.path;
    for (const ex of this.settings.excluded_folder) {
      if (!ex.folder) continue;
      const normalizedEx = obsidian.normalizePath(ex.folder);
      if (!this.settings.use_regex_to_check_for_excluded_folder) {
        if (
          currentPath === normalizedEx ||
          currentPath.startsWith(normalizedEx + "/")
        )
          return true;
      } else {
        if (new RegExp(ex.folder).test(currentPath)) return true;
      }
    }
    return false;
  }

  parseDynamicPath(path) {
    return path.replace(/{{date:(.*?)}}/g, (match, format) =>
      window.moment().format(format)
    );
  }

  registerCommands() {
    this.addCommand({
      id: "batch-run-all",
      name: "보관함 전체 노트 규칙 재배치 (Batch Process)",
      callback: () => {
        const files = this.app.vault.getMarkdownFiles();
        files.forEach((f) => this.fileCheck(f, null, "cmd"));
        new obsidian.Notice(`[KK] ${files.length}개의 노트를 검사했습니다.`);
      },
    });

    this.addCommand({
      id: "undo-last-move",
      name: "마지막 이동 취소 (Undo)",
      callback: async () => {
        const last = this.settings.last_move_record;
        if (!last) return new obsidian.Notice("기록이 없습니다.");
        const file = this.app.vault.getAbstractFileByPath(last.to);
        if (file) {
          await this.app.fileManager.renameFile(file, last.from);
          this.settings.last_move_record = null;
          await this.saveSettings();
          new obsidian.Notice("이전 위치로 복구 완료.");
        }
      },
    });
  }

  setStatusBarIndicator() {
    if (!this.settings.statusBar_trigger_indicator) return;
    const statusEl = this.addStatusBarItem();
    const updateStatus = () => {
      const mode =
        this.settings.trigger_auto_manual === "Automatic" ? "[A]" : "[M]";
      statusEl.setText(mode);
      statusEl.setAttribute(
        "title",
        `KK-Auto Note Mover: ${this.settings.trigger_auto_manual}`
      );
    };
    updateStatus();
    this.registerEvent(this.app.vault.on("config-changed", updateStatus));
  }

  async loadSettings() {
    this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
  }
  async saveSettings() {
    await this.saveData(this.settings);
  }
}

// --- 설정 탭 UI 클래스 (상세 가이드 및 아이콘 포함) ---
class KKAutoNoteMoverSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();

    // 헤더
    containerEl.createEl("h2", { text: "KK-Auto Note Mover" });
    const infoDiv = containerEl.createEl("div", { cls: "kanm-info" });
    infoDiv.innerHTML = `Author: <strong>Nero-kk</strong> | 
            <a href="https://github.com/Nero-kk">GitHub</a> | 
            <a href="https://buymeacoffee.com/nerokk">Buy Me a Coffee ☕</a>`;

    containerEl.createEl("p", {
      text: "규칙에 따라 활성화된 노트를 지정된 폴더로 자동 이동시킵니다.",
      cls: "setting-item-description",
    });

    containerEl.createEl("hr");

    // 캘린더 섹션
    containerEl.createEl("h3", { text: "📅 Calendar 전용 자동 정리" });
    containerEl.createEl("p", {
      text: "지정된 폴더 내 날짜 형식의 노트를 월별 폴더(YYYY-MM)로 우선 분류합니다.",
      cls: "setting-item-description",
    });

    new obsidian.Setting(containerEl)
      .setName("날짜 형식")
      .setDesc("노트 제목의 형식 (예: YYYY-MM-DD(ddd))")
      .addText((t) =>
        t
          .setValue(this.plugin.settings.calendar_date_format)
          .onChange(async (v) => {
            this.plugin.settings.calendar_date_format = v;
            await this.plugin.saveSettings();
          })
      );

    new obsidian.Setting(containerEl)
      .setName("노트 감시 위치")
      .setDesc("날짜 노트를 감시할 기준 폴더 경로")
      .addText((t) =>
        t
          .setPlaceholder("Calendar/Note")
          .setValue(this.plugin.settings.calendar_note_location)
          .onChange(async (v) => {
            this.plugin.settings.calendar_note_location = v;
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("hr");

    // 트리거 섹션
    containerEl.createEl("h3", { text: "Trigger" });
    const triggerDesc = containerEl.createEl("div", {
      cls: "setting-item-description",
    });
    triggerDesc.innerHTML = `트리거 활성화 방식을 선택하세요.<br>
            <strong>Automatic:</strong> 생성, 수정, 이름 변경 시 즉시 작동합니다.<br>
            <strong>Manual:</strong> 자동으로 이동하지 않으며 명령어로만 작동합니다.`;

    new obsidian.Setting(containerEl)
      .setName("트리거 방식 선택")
      .addDropdown((dd) =>
        dd
          .addOption("Automatic", "Automatic")
          .addOption("Manual", "Manual")
          .setValue(this.plugin.settings.trigger_auto_manual)
          .onChange(async (v) => {
            this.plugin.settings.trigger_auto_manual = v;
            await this.plugin.saveSettings();
            this.display();
          })
      );

    new obsidian.Setting(containerEl)
      .setName("Use regular expressions to check for tags")
      .setDesc("태그 검사 시 정규표현식을 사용합니다. (예: ^#tag$)")
      .addToggle((t) =>
        t
          .setValue(this.plugin.settings.use_regex_to_check_for_tags)
          .onChange(async (v) => {
            this.plugin.settings.use_regex_to_check_for_tags = v;
            await this.plugin.saveSettings();
          })
      );

    containerEl.createEl("hr");

    // 이동 규칙 섹션
    containerEl.createEl("h3", { text: "Add new rule" });
    const ruleGuide = containerEl.createEl("div", {
      cls: "setting-item-description",
    });
    ruleGuide.innerHTML = `1. 대상 폴더를 선택하세요.<br>
            2. 태그나 제목 정규식 중 하나를 입력하세요.<br>
            3. 위에서부터 순서대로 검사하며, 첫 번째 일치하는 규칙을 따릅니다.`;

    new obsidian.Setting(containerEl).setName("규칙 추가").addButton((b) =>
      b
        .setButtonText("+")
        .setCta()
        .onClick(async () => {
          this.plugin.settings.folder_tag_pattern.push({
            folder: "",
            tag: "",
            pattern: "",
          });
          await this.plugin.saveSettings();
          this.display();
        })
    );

    this.plugin.settings.folder_tag_pattern.forEach((rule, i) => {
      const s = new obsidian.Setting(containerEl)
        .addSearch((t) =>
          t
            .setPlaceholder("이동 폴더")
            .setValue(rule.folder)
            .onChange(async (v) => {
              rule.folder = v;
              await this.plugin.saveSettings();
            })
        )
        .addSearch((t) =>
          t
            .setPlaceholder("#태그")
            .setValue(rule.tag)
            .onChange(async (v) => {
              rule.tag = v;
              await this.plugin.saveSettings();
            })
        )
        .addText((t) =>
          t
            .setPlaceholder("Title by regex")
            .setValue(rule.pattern)
            .onChange(async (v) => {
              rule.pattern = v;
              await this.plugin.saveSettings();
            })
        )
        .addExtraButton((b) =>
          b
            .setIcon("up-chevron-glyph")
            .setTooltip("위로")
            .onClick(async () => {
              if (i > 0) {
                [
                  this.plugin.settings.folder_tag_pattern[i],
                  this.plugin.settings.folder_tag_pattern[i - 1],
                ] = [
                  this.plugin.settings.folder_tag_pattern[i - 1],
                  this.plugin.settings.folder_tag_pattern[i],
                ];
                await this.plugin.saveSettings();
                this.display();
              }
            })
        )
        .addExtraButton((b) =>
          b
            .setIcon("down-chevron-glyph")
            .setTooltip("아래로")
            .onClick(async () => {
              if (i < this.plugin.settings.folder_tag_pattern.length - 1) {
                [
                  this.plugin.settings.folder_tag_pattern[i],
                  this.plugin.settings.folder_tag_pattern[i + 1],
                ] = [
                  this.plugin.settings.folder_tag_pattern[i + 1],
                  this.plugin.settings.folder_tag_pattern[i],
                ];
                await this.plugin.saveSettings();
                this.display();
              }
            })
        )
        .addExtraButton((b) =>
          b
            .setIcon("cross")
            .setTooltip("삭제")
            .onClick(async () => {
              this.plugin.settings.folder_tag_pattern.splice(i, 1);
              await this.plugin.saveSettings();
              this.display();
            })
        );
      s.infoEl.remove();
    });

    containerEl.createEl("hr");

    // 제외 폴더 섹션
    containerEl.createEl("h3", { text: "Add Excluded Folder" });
    new obsidian.Setting(containerEl)
      .setName("제외 폴더 추가")
      .setDesc("이 폴더 하위의 노트는 절대 이동되지 않습니다.")
      .addButton((b) =>
        b.setButtonText("+").onClick(async () => {
          this.plugin.settings.excluded_folder.push({ folder: "" });
          await this.plugin.saveSettings();
          this.display();
        })
      );

    this.plugin.settings.excluded_folder.forEach((ex, i) => {
      const s = new obsidian.Setting(containerEl)
        .addSearch((t) =>
          t
            .setPlaceholder("제외 경로")
            .setValue(ex.folder)
            .onChange(async (v) => {
              ex.folder = v;
              await this.plugin.saveSettings();
            })
        )
        .addExtraButton((b) =>
          b.setIcon("cross").onClick(async () => {
            this.plugin.settings.excluded_folder.splice(i, 1);
            await this.plugin.saveSettings();
            this.display();
          })
        );
      s.infoEl.remove();
    });

    containerEl.createEl("hr");

    // 고급 설정
    containerEl.createEl("h3", { text: "Advanced Settings" });
    new obsidian.Setting(containerEl)
      .setName("미리보기 모드 (Dry Run)")
      .addToggle((t) =>
        t.setValue(this.plugin.settings.dry_run_mode).onChange(async (v) => {
          this.plugin.settings.dry_run_mode = v;
          await this.plugin.saveSettings();
        })
      );
    new obsidian.Setting(containerEl).setName("폴더 자동 생성").addToggle((t) =>
      t
        .setValue(this.plugin.settings.auto_create_folder)
        .onChange(async (v) => {
          this.plugin.settings.auto_create_folder = v;
          await this.plugin.saveSettings();
        })
    );
    new obsidian.Setting(containerEl)
      .setName("제외 태그")
      .setDesc("쉼표로 구분 (#draft, #ignore)")
      .addText((t) =>
        t.setValue(this.plugin.settings.excluded_tags).onChange(async (v) => {
          this.plugin.settings.excluded_tags = v;
          await this.plugin.saveSettings();
        })
      );
  }
}

module.exports = KKAutoNoteMover;
