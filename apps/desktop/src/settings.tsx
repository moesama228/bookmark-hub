import { useEffect, useRef, useState } from "react";
import { RotateCcw, Bell, Power, Dock, ExternalLink, Moon, ChevronRight, BookOpen } from "lucide-react";
import {
  dockVisible,
  errorText,
  preferences,
  settingsPanel,
  type Preferences,
  type Setting,
} from "./api";
import { version } from "../../../package.json";
import { Spinner, Warning } from "./ui";

const options = [
  {
    key: "login",
    title: "登录时自动启动",
    description: "登录 Mac 后自动连接已配对的浏览器。",
    Icon: Power,
  },
  {
    key: "dock",
    title: "在程序坞中显示 Bookmark Hub",
    description: "关闭后也会从 ⌘Tab 中隐藏，仍可从菜单栏打开。",
    Icon: Dock,
  },
  {
    key: "notifications",
    title: "异常通知",
    description: "拦截或写入失败时提醒，不显示书签名称和网址。",
    Icon: Bell,
  },
] as const;
export function Settings({ help, reset }: { help: () => void; reset?: () => void }) {
  const [actual, setActual] = useState<Partial<Preferences & { dock: "on" | "off" }>>({});
  const [pending, setPending] = useState<Setting | "dock">();
  const [error, setError] = useState("");
  const serial = useRef({ permissions: 0, dock: 0 });
  const saving = useRef(false);
  // A quick Dock toggle must not discard a pending system permission read.
  async function refreshGroup(group: "permissions" | "dock", result: Promise<typeof actual>) {
    const request = ++serial.current[group];
    try {
      const values = await result;
      if (request === serial.current[group]) setActual((previous) => ({ ...previous, ...values }));
    } catch (e) {
      if (request === serial.current[group]) setError(errorText(e));
    }
  }
  async function load(key?: Setting | "dock") {
    if (saving.current) return;
    if (key) {
      saving.current = true;
      setPending(key);
    }
    setError("");
    try {
      const enabled = key ? actual[key] === "off" : undefined;
      await Promise.all([
        key !== "dock" && refreshGroup("permissions", preferences(key, enabled)),
        !key || key === "dock"
          ? refreshGroup(
              "dock",
              dockVisible(enabled).then((visible) => ({ dock: visible ? "on" : "off" })),
            )
          : undefined,
      ]);
    } finally {
      if (key) {
        saving.current = false;
        setPending(undefined);
      }
    }
  }
  useEffect(() => {
    const refresh = () => void load();
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      serial.current.permissions++;
      serial.current.dock++;
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return (
    <section className="settings">
      <h1>设置</h1>
      <h2>通用</h2>
      <div className="list">
        {options.map(({ key, title, description, Icon }) => {
          const value = actual[key];
          const approval = key !== "dock" && (value === "approval" || value === "quiet");
          return (
            <div className="setting" key={key}>
              <span className={"setting-icon " + key}>
                <Icon />
              </span>
              <div>
                <b id={key + "-label"}>{title}</b>
                <p id={key + "-note"}>{description}</p>
                {approval && (
                  <>
                    <p className="approval" role="status" id={key + "-status"}>
                      {value === "quiet"
                        ? "通知已静默，不会弹出横幅或提醒。"
                        : "尚未启用，请在系统设置中允许。"}
                    </p>
                    <div className="permission-actions">
                      <button
                        className="text"
                        onClick={() => void settingsPanel(key).catch((e) => setError(errorText(e)))}
                      >
                        打开系统设置
                        <ExternalLink />
                      </button>
                      {value === "approval" && (
                        <button className="text" disabled={!!pending} onClick={() => void load(key)}>
                          取消启用
                        </button>
                      )}
                    </div>
                  </>
                )}
                {value === "unavailable" && <p>请从已安装的应用包打开此设置。</p>}
              </div>
              <button
                type="button"
                role="switch"
                aria-busy={pending === key}
                aria-checked={value === "on" || value === "quiet"}
                className="switch"
                aria-labelledby={key + "-label"}
                aria-describedby={key + "-note" + (approval ? " " + key + "-status" : "")}
                disabled={!!pending || !value || value === "unavailable" || value === "approval"}
                onClick={() => void load(key)}
              >
                <span>{pending === key && <Spinner />}</span>
              </button>
            </div>
          );
        })}
      </div>
      {error && (
        <Warning>
          {error}{" "}
          <button className="text" onClick={() => void load()}>
            重试
          </button>
        </Warning>
      )}
      <h2>关于 Bookmark Hub</h2>
      <div className="list">
        <div className="setting">
          <span className="setting-icon">
            <Moon />
          </span>
          <div>
            <b>关闭窗口后继续同步</b>
            <p>可从菜单栏重新打开。唤醒 Mac 后自动核对，暂停状态保留。</p>
          </div>
        </div>
        {reset && (
          <button className="setting" onClick={reset}>
            <span className="setting-icon">
              <RotateCcw />
            </span>
            <b>重新设置同步</b>
            <ChevronRight />
          </button>
        )}
        <button className="setting" onClick={help}>
          <span className="setting-icon">
            <BookOpen />
          </span>
          <b>查看使用说明</b>
          <ChevronRight />
        </button>
      </div>
      <div className="about">
        <img src="/brand.svg" alt="" />
        Bookmark Hub <span>版本 {version}</span>
      </div>
    </section>
  );
}
