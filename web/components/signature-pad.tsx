'use client';

// An optional drawn signature, sent as a small PNG in a hidden form field. The typed name is
// still what identifies the signer.
import { useRef, useState } from 'react';

export function SignaturePad({ name = 'signature' }: { name?: string }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const drawing = useRef(false);
  const [image, setImage] = useState('');

  const point = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const box = event.currentTarget.getBoundingClientRect();
    return [((event.clientX - box.left) * event.currentTarget.width) / box.width, ((event.clientY - box.top) * event.currentTarget.height) / box.height] as const;
  };

  return (
    <div className="space-y-1 text-sm">
      <p className="font-medium">Draw your signature (optional)</p>
      <canvas
        ref={canvas}
        width={500}
        height={150}
        aria-label="Signature drawing area"
        className="w-full max-w-md touch-none rounded-md border border-slate-300 bg-white"
        onPointerDown={(event) => {
          drawing.current = true;
          event.currentTarget.setPointerCapture(event.pointerId);
          const pen = event.currentTarget.getContext('2d')!;
          pen.lineWidth = 2;
          pen.lineCap = 'round';
          pen.beginPath();
          pen.moveTo(...point(event));
        }}
        onPointerMove={(event) => {
          if (!drawing.current) return;
          const pen = event.currentTarget.getContext('2d')!;
          pen.lineTo(...point(event));
          pen.stroke();
        }}
        onPointerUp={(event) => {
          drawing.current = false;
          setImage(event.currentTarget.toDataURL('image/png'));
        }}
      />
      <input type="hidden" name={name} value={image} />
      <button
        type="button"
        className="text-indigo-700 hover:underline"
        onClick={() => {
          canvas.current!.getContext('2d')!.clearRect(0, 0, 500, 150);
          setImage('');
        }}
      >
        Clear drawing
      </button>
    </div>
  );
}
