import { useEffect, useRef, useState } from "react";

type Detector = { detect: (source: HTMLVideoElement) => Promise<{ rawValue: string }[]> };
type DetectorClass = { new (options: { formats: string[] }): Detector };
function detectorClass(): DetectorClass | null {
  return (window as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector ?? null;
}

export const canScan = () => detectorClass() !== null && !!navigator.mediaDevices?.getUserMedia;

export function Scanner({ onRead, onClose }: { onRead: (text: string) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer = 0;
    let stopped = false;
    const Detector = detectorClass();
    if (!Detector) return;
    const detector = new Detector({ formats: ["qr_code"] });
    navigator.mediaDevices
      .getUserMedia({ video: { facingMode: "environment" } })
      .then((media) => {
        if (stopped) return media.getTracks().forEach((track) => track.stop());
        stream = media;
        if (video.current) {
          video.current.srcObject = media;
          video.current.play().catch(() => undefined);
        }
        const look = async () => {
          if (stopped || !video.current) return;
          try {
            const found = await detector.detect(video.current);
            if (found[0]?.rawValue) return onRead(found[0].rawValue);
          } catch {
            /* Not ready yet; try again. */
          }
          timer = window.setTimeout(look, 300);
        };
        look();
      })
      .catch(() => setProblem("Album couldn't use the camera. Check the camera permission for this site."));
    return () => {
      stopped = true;
      clearTimeout(timer);
      stream?.getTracks().forEach((track) => track.stop());
    };
  }, [onRead]);
  return (
    <div className="stack">
      {problem ? <p className="small">{problem}</p> : <video ref={video} className="scan" muted playsInline aria-label="Camera view for scanning" />}
      <button type="button" className="btn second" onClick={onClose}>
        Stop scanning
      </button>
    </div>
  );
}
