import React, { useRef, useState } from 'react';
import {
  Eraser,
  FileUp,
  Paintbrush,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';

interface WelcomeScreenProps {
  loading: boolean;
  error: string | null;
  onOpenFile: (file: File) => void;
  onOpenSample: () => void;
}

export const WelcomeScreen: React.FC<WelcomeScreenProps> = ({
  loading,
  error,
  onOpenFile,
  onOpenSample,
}) => {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const handleFiles = (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    onOpenFile(file);
  };

  return (
    <main className="welcome-screen">
      <div className="welcome-card">
        <div className="welcome-head">
          <span className="privacy-pill" style={{ alignSelf: 'flex-start' }}>
            <ShieldCheck size={13} aria-hidden="true" />
            全程本地处理，不上传服务器
          </span>
          <h1 className="welcome-title">本地 PDF 脱敏编辑器</h1>
          <p className="welcome-desc">
            在浏览器内存中直接完成页面删除、元素移除与彩色涂画。默认以高清光栅化导出被修改页面，彻底清除底层可提取的敏感信息。
          </p>
        </div>

        <div
          className={`dropzone${dragOver ? ' is-dragover' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            handleFiles(e.dataTransfer.files);
          }}
        >
          <div className="dropzone-icon">
            <FileUp size={22} aria-hidden="true" />
          </div>
          <div>
            <p className="dropzone-title">
              {loading ? '正在解析 PDF 文件...' : '拖拽 PDF 文件到这里，或点击选择'}
            </p>
            <p className="dropzone-sub">支持多页 PDF、扫描件与中文文档（内置离线 CMap 字体映射）</p>
          </div>

          <div className="dropzone-actions">
            <button
              type="button"
              className="btn btn--primary"
              onClick={() => inputRef.current?.click()}
              disabled={loading}
            >
              <FileUp size={15} aria-hidden="true" />
              打开本地 PDF
            </button>
            <button
              type="button"
              className="btn"
              onClick={onOpenSample}
              disabled={loading}
            >
              <Sparkles size={15} aria-hidden="true" />
              生成示例 PDF 体验
            </button>
          </div>

          <input
            ref={inputRef}
            type="file"
            accept=".pdf,application/pdf"
            className="sr-only"
            onChange={(e) => {
              handleFiles(e.target.files);
              e.target.value = '';
            }}
          />
        </div>

        {error && (
          <div className="error-banner" role="alert">
            {error}
          </div>
        )}

        <div className="feature-list">
          <div className="feature-item">
            <Trash2 size={17} className="feature-item-icon" aria-hidden="true" />
            <div>
              <h2 className="feature-item-title">删除某页</h2>
              <p className="feature-item-desc">缩略图一键删除或恢复整页，导出后彻底剔除。</p>
            </div>
          </div>
          <div className="feature-item">
            <Eraser size={17} className="feature-item-icon" aria-hidden="true" />
            <div>
              <h2 className="feature-item-title">删除元素 / 多页同位置清除</h2>
              <p className="feature-item-desc">点击即删文字与图片，支持一键批量清除多页页眉、页脚与固定印章。</p>
            </div>
          </div>
          <div className="feature-item">
            <Paintbrush size={17} className="feature-item-icon" aria-hidden="true" />
            <div>
              <h2 className="feature-item-title">彩色涂画与遮挡</h2>
              <p className="feature-item-desc">画笔、色块与荧光笔，支持预设及自定义颜色。</p>
            </div>
          </div>
          <div className="feature-item">
            <ShieldCheck size={17} className="feature-item-icon" aria-hidden="true" />
            <div>
              <h2 className="feature-item-title">彻底脱敏导出</h2>
              <p className="feature-item-desc">物理清除修改页底层文字与文档元数据，防二次提取。</p>
            </div>
          </div>
        </div>
      </div>
    </main>
  );
};
