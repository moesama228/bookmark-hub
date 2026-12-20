import { Modal } from "./ui";
export function Help({ close }: { close: () => void }) {
  return (
    <Modal title="使用说明" close={close}>
      <article>
        <details open>
          <summary>如何开始同步？</summary>
          <p>
            在本机各浏览器加载同一个连接器，分别配对。首次建议在每端新建一个测试目录。默认合并各端书签，排序基准只决定顺序。只同步所选目录内的内容，不复制所选目录本身。
          </p>
        </details>
        <details>
          <summary>连接器版本不一致怎么办？</summary>
          <p>
            请保持浏览器开发者模式开启。固定目录中的连接器从 0.7.2
            起支持空闲时自动更新。若版本提醒持续或升级后一直离线，待写入完成，在概览点浏览器名称
            →「管理连接器」→「管理扩展」。已用固定目录时点「重新加载」。从应用包或备份迁移时，用「加载解压后的扩展」选择固定目录。不要移除扩展或重置同步。
          </p>
        </details>
        <details>
          <summary>如何从测试目录切换到书签栏？</summary>
          <p>
            先导出各端书签，在设置中选择「重新设置同步」。确认配对已解除后再删除测试目录，重新配对各端的书签栏。
          </p>
        </details>
        <details>
          <summary>如何以一个浏览器为准？</summary>
          <p>
            首次预览时选择「以一个浏览器为准」，核对来源和其他目录将被移除的内容。保持各端在线，等核对一致后再编辑。此后恢复双向同步。
          </p>
        </details>
        <details>
          <summary>哪些数据会离开这台 Mac？</summary>
          <p>
            Bookmark Hub
            只在本机传输和保存书签。如果目标浏览器启用了账号同步，所选目录的内容也可能上传到该浏览器的账号。
          </p>
        </details>
        <details>
          <summary>关闭窗口后还能同步吗？</summary>
          <p>
            可以。默认可从程序坞或用 ⌘Tab
            切回应用。隐藏程序坞图标后，可从菜单栏的书签图标打开应用，也可用 Spotlight 搜索 Bookmark
            Hub。退出应用会停止同步。下次打开应用和浏览器时会自动核对，也可在连接器点「立即连接」。离线期间只核对最终差异。
          </p>
        </details>
        <details>
          <summary>常用快捷键</summary>
          <p>
            ⌘1 同步概览　⌘2 操作日志　⌘3 备份与恢复
            <br />
            ⌘, 设置　⌘R 立即核对　⌘F 搜索日志
          </p>
        </details>
        <details>
          <summary>什么时候需要确认删除？</summary>
          <p>
            清空、删掉最后一个网址或移出目录都会暂停传播。每端在一分钟内累计删除达到 20% 时也会暂停，最少
            2 项、最多 30 项。文件夹和里面的每一项都计数。
          </p>
        </details>
        <details>
          <summary>如何恢复误删的书签？</summary>
          <p>
            在「版本历史」选中误删前的书签或目录，检查各端差异后恢复。「浏览器原始备份」和「操作前备份」只还原对应浏览器，成功后会解除配对。
          </p>
        </details>
      </article>
    </Modal>
  );
}
