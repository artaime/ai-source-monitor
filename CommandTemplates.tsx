import { useRef, useState } from "react";
import { BookOpen, Check, Copy, X } from "lucide-react";

const templates = [
  [
    "订阅、即时通知和每日简报",
    "订阅【消息源链接】，放入【分组名称】，每 5 分钟检查一次。出现【关注的变化】时，立即通知【钉钉群名称】。同时加入【简报名称】，没有就新建，每天北京时间 08:30 发到同一群。通知和简报都只要重要消息。请合并为一张计划卡。",
  ],
  [
    "设置条件通知",
    "为【消息源名称】设置即时通知。当【触发条件】时，通知【钉钉群名称】，排除【不需要的情况】。",
  ],
  [
    "新建每日简报",
    "新建简报【简报名称】，加入【消息源列表】，只收录重要和精选消息，每天北京时间【推送时间】发到【通知渠道名称】。",
  ],
  [
    "整理订阅分组",
    "把【消息源列表】移到【分组名称】，每【分钟数】分钟检查一次，其他设置保持不变。",
  ],
  [
    "开启自动分析",
    "为【消息源列表】开启自动分析，每个来源每天最多分析【次数】次。",
  ],
  [
    "汇总重要更新",
    "汇总【时间范围】内关于【主题】的重要消息，按影响大小排序，逐条说明变化和影响，并附原文链接。",
  ],
  [
    "排查未收到的通知",
    "检查【消息源名称】最近的消息为什么没有推送到【钉钉群名称】。请核对采集、评级、通知条件和投递记录，先说明原因，不修改设置。",
  ],
];

export function CommandTemplates() {
  const dialog = useRef<HTMLDialogElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState("");
  const [failed, setFailed] = useState("");

  async function copy(title: string, text: string) {
    setFailed("");
    setCopied("");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(title);
    } catch {
      setFailed(title);
    }
  }

  return (
    <>
      <button
        className="templateTrigger"
        aria-haspopup="dialog"
        onClick={() => {
          setCopied("");
          setFailed("");
          dialog.current?.showModal();
          list.current?.scrollTo(0, 0);
        }}
      >
        <BookOpen />
        指令模板
      </button>
      <dialog className="commandTemplates" ref={dialog} aria-label="指令模板">
        <div className="pickerTop">
          <h3>指令模板</h3>
          <button
            aria-label="关闭指令模板"
            onClick={() => dialog.current?.close()}
          >
            <X />
          </button>
        </div>
        <p>复制后粘贴到助手输入框，把【】中的内容换成你的信息。</p>
        <div className="templateList" ref={list}>
          {templates.map(([title, text]) => (
            <section key={title}>
              <div className="pickerTop">
                <b>{title}</b>
                <button
                  aria-label={(copied === title ? "已复制" : "复制") + title}
                  aria-live="polite"
                  onClick={() => copy(title, text)}
                >
                  {copied === title ? <Check /> : <Copy />}
                  {copied === title ? "已复制" : "复制"}
                </button>
              </div>
              <p>
                {text
                  .split(/(【[^】]+】)/)
                  .map((part, i) =>
                    part.startsWith("【") ? <mark key={i}>{part}</mark> : part,
                  )}
              </p>
              {failed === title && (
                <small role="alert">
                  无法访问剪贴板，请选中上面的文字手动复制。
                </small>
              )}
            </section>
          ))}
        </div>
      </dialog>
    </>
  );
}
