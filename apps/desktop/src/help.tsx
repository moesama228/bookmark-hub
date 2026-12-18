import { Modal } from "./ui";
export function Help({ close }: { close: () => void }) {
  return (
    <Modal title="使用说明" close={close}>
      <article>
        <details open>
          <summary>如何开始同步？</summary>
          <p>
            在本机各浏览器加载同一个连接器，分别配对。首次建议在每端新建一个测试目录。打开预览，选择排序基准，确认后开始同步。只同步所选目录内的内容，不复制所选目录本身。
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
            可以。点菜单栏的书签图标，可直接核对、暂停同步、打开窗口或退出应用。浏览器关闭时，变更会等下次连接再核对。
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
