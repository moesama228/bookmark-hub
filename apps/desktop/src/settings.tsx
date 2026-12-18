import { useEffect, useRef, useState } from "react";
import { Bell, Power, ExternalLink, Moon, ChevronRight, BookOpen } from "lucide-react";
import { errorText, preferences, settingsPanel, type Preferences, type Setting } from "./api";
import { version } from "../../../package.json";
import { Spinner, Warning } from "./ui";

const options = [
  {
    key: "login",
    title: "登录时自动启动",
    description: "登录 Mac 后在菜单栏运行，已配对的浏览器会自动连接。",
    Icon: Power,
  },
  {
    key: "notifications",
    title: "异常通知",
    description: "遇到拦截或写入失败时提醒。通知中不显示书签名称和网址。",
    Icon: Bell,
  },
] as const;
export function Settings({ help }: { help: () => void }) {
  const [actual, setActual] = useState<Preferences>();
  const [pending, setPending] = useState<Setting>();
  const [error, setError] = useState("");
  const serial = useRef(0);
  const saving = useRef(false);
  async function load(key?: Setting) {
    if (saving.current) return;
    const request = ++serial.current;
    if (key) {
      saving.current = true;
      setPending(key);
    }
    setError("");
    try {
      const result = await preferences(key, key ? actual?.[key] === "off" : undefined);
      if (request === serial.current) setActual(result);
    } catch (e) {
      if (request === serial.current) setError(errorText(e));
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
      serial.current++;
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return (
    <section className="settings">
      <h1>设置</h1>
      <h2>这台 Mac</h2>
      <div className="list">
        {options.map(({ key, title, description, Icon }) => {
          const value = actual?.[key];
          const approval = value === "approval" || value === "quiet";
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
                        ? "系统已静默投递。请在「通知」里选择横幅或提醒。"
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
                      <button className="text" disabled={!!pending} onClick={() => void load(key)}>
                        {value === "quiet" ? "停用通知" : "取消启用"}
                      </button>
                    </div>
                  </>
                )}
                {value === "unavailable" && <p>请从已安装的应用包打开此设置。</p>}
              </div>
              {pending === key ? (
                <Spinner />
              ) : (
                <button
                  type="button"
                  role="switch"
                  aria-checked={value === "on" || value === "quiet"}
                  className="switch"
                  aria-labelledby={key + "-label"}
                  aria-describedby={key + "-note" + (approval ? " " + key + "-status" : "")}
                  disabled={!!pending || !value || value === "unavailable" || approval}
                  onClick={() => void load(key)}
                >
                  <span />
                </button>
              )}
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
      <h2>后台运行</h2>
      <div className="list">
        <div className="setting">
          <span className="setting-icon">
            <Moon />
          </span>
          <div>
            <b>关闭窗口后继续同步</b>
            <p>可从菜单栏重新打开。Mac 唤醒后会自动核对，已暂停的同步保持暂停。</p>
          </div>
        </div>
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
