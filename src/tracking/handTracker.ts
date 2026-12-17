export interface HandPoint {
  x: number; // 0 ~ 1 normalized
  y: number; // 0 ~ 1 normalized
  z?: number;
}

export interface SingleHandState {
  id: number;           // 0: P1, 1: P2
  label: string;        // 'P1' | 'P2'
  color: string;        // 主色調
  accentColor: string;  // 捏合亮色
  isPinching: boolean;
  pinchDistance: number;
  cursorScreenX: number; // Pixels
  cursorScreenY: number; // Pixels
  cursorNormX: number;   // 0 ~ 1
  cursorNormY: number;   // 0 ~ 1
  landmarks: HandPoint[];
}

export interface MultiHandGestureState {
  handsCount: number;
  hands: SingleHandState[];
  temporarilyMissing?: number[];
}

export class HandTracker {
  private videoEl: HTMLVideoElement;
  private canvasEl: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private camera: any = null;
  private hands: any = null;

  private isRunning: boolean = false;
  private maxHands: number = 4; // 支援偵測最多 4 隻手（避免單側玩家雙手入鏡時擠掉另一側玩家）
  private isMultiplayerMode: boolean = false; // 單人模式下所有偵測到的手全歸屬 P1

  // 雙手平滑濾波紀錄
  private smoothCoords: { [id: number]: { x: number; y: number } } = {};
  private lastSeen = new Map<number, number>();
  private pinchStates: { [id: number]: boolean } = {
    0: false,
    1: false
  };

  private currentMultiState: MultiHandGestureState = {
    handsCount: 0,
    hands: []
  };

  private onStateChangeCallback: ((state: MultiHandGestureState) => void) | null = null;

  constructor(videoElement: HTMLVideoElement, overlayCanvas: HTMLCanvasElement) {
    this.videoEl = videoElement;
    this.canvasEl = overlayCanvas;
    this.ctx = overlayCanvas.getContext('2d');
    this.handleResize();
    window.addEventListener('resize', () => this.handleResize());
  }

  private handleResize() {
    this.canvasEl.width = window.innerWidth;
    this.canvasEl.height = window.innerHeight;
  }

  public setOnStateChange(cb: (state: MultiHandGestureState) => void) {
    this.onStateChangeCallback = cb;
  }

  public setMultiplayerMode(isMulti: boolean) {
    if (this.isMultiplayerMode !== isMulti) this.resetTracking();
    this.isMultiplayerMode = isMulti;
  }

  public async start(): Promise<boolean> {
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        console.warn('getUserMedia not available in this context, using mouse/touch mode.');
        return false;
      }
      if ((window as any).Hands && (window as any).Camera) {
        await this.initMediaPipe();
        return true;
      } else {
        console.warn('MediaPipe library not loaded yet, waiting or fallback...');
        return false;
      }
    } catch (e) {
      console.error('Failed to start hand tracker:', e);
      this.isRunning = false;
      return false;
    }
  }

  private async initMediaPipe() {
    const Hands = (window as any).Hands;
    const Camera = (window as any).Camera;

    this.hands = new Hands({
      locateFile: (file: string) => {
        return `https://cdn.jsdelivr.net/npm/@mediapipe/hands/${file}`;
      }
    });

    this.hands.setOptions({
      maxNumHands: this.maxHands,
      modelComplexity: 1,
      minDetectionConfidence: 0.65,
      minTrackingConfidence: 0.65
    });

    this.hands.onResults((results: any) => this.onResults(results));

    this.camera = new Camera(this.videoEl, {
      onFrame: async () => {
        if (this.isRunning && this.hands) {
          try {
            await this.hands.send({ image: this.videoEl });
          } catch (err) {
            // 忽略單幀推論錯誤
          }
        }
      },
      width: 1280,
      height: 720
    });

    this.isRunning = true;
    await this.camera.start();
  }

  public stop() {
    this.isRunning = false;
    this.resetTracking();
    if (this.camera) {
      try {
        this.camera.stop();
      } catch (e) {}
    }
  }

  private resetTracking() {
    this.lastSeen.clear();
    this.smoothCoords = {};
    this.pinchStates = {};
    this.currentMultiState = { handsCount: 0, hands: [] };
    this.ctx?.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
    this.onStateChangeCallback?.(this.currentMultiState);
  }

  private onResults(results: any) {
    if (!this.isRunning) return;
    const now = performance.now();
    const aspect = this.videoEl.videoWidth / this.videoEl.videoHeight || 16 / 9;
    if (!this.ctx) return;
    const w = this.canvasEl.width;
    const h = this.canvasEl.height;

    // 清空畫布
    this.ctx.clearRect(0, 0, w, h);

    // 雙人模式下繪製畫面中央左右分區輔助基準線 (左半畫面 = 1P / 右半畫面 = 2P)
    if (this.isMultiplayerMode) {
      this.drawZoneDivider(w, h);
    }

    const activeHands: SingleHandState[] = [];

    if (results.multiHandLandmarks && results.multiHandLandmarks.length > 0) {
      // 解析所有偵測到的手部特徵與鏡像螢幕座標
      const detectedRaw = results.multiHandLandmarks.map((landmarks: any[], originalIdx: number) => {
        const thumb = landmarks[4];
        const index = landmarks[8];
        const wrist = landmarks[0];
        const middleKnuckle = landmarks[9];

        // 鏡像座標翻轉 (Mirror: 0 為畫面最左，1 為畫面最右)
        const mirroredThumbX = 1 - thumb.x;
        const mirroredIndexX = 1 - index.x;
        const mirroredWristX = 1 - wrist.x;
        const mirroredPalmX = 1 - middleKnuckle.x;

        const rawX = (mirroredThumbX + mirroredIndexX) / 2;
        const rawY = (thumb.y + index.y) / 2;

        // 結合「手腕→前臂身體延伸向量」與「手部位置」計算該名玩家與手所在的畫面左右位置：
        // 站在畫面左半邊的人，手腕與前臂源頭必定在左側 (< 0.5) => 1P
        // 站在畫面右半邊的人，手腕與前臂源頭必定在右側 (>= 0.5) => 2P
        const forearmOriginX = Math.max(0, Math.min(1, mirroredWristX + (mirroredWristX - mirroredPalmX) * 0.85));
        const personAnchorX = forearmOriginX * 0.55 + mirroredWristX * 0.25 + rawX * 0.20;

        const palmDist = Math.max(0.001, Math.hypot((wrist.x - middleKnuckle.x) * aspect, wrist.y - middleKnuckle.y));
        const pinchDist = Math.hypot((thumb.x - index.x) * aspect, thumb.y - index.y);
        const pinchThreshold = palmDist * 0.42;
        const releaseThreshold = palmDist * 0.65;

        return {
          landmarks,
          rawX,
          rawY,
          personAnchorX,
          minPinchDist: pinchDist,
          pinchThreshold,
          releaseThreshold,
          originalIdx
        };
      });

      // 決定每隻手歸屬的 handId (0 = 1P 畫面左半邊, 1 = 2P 畫面右半邊)
      const assignedHands: Array<{ handId: number; hData: typeof detectedRaw[0] }> = [];

      if (this.isMultiplayerMode) {
        // 雙人模式 (Co-op / VS)：嚴格依據畫面左半部 (< 0.5) 為 1P、畫面右半部 (>= 0.5) 為 2P
        const leftZoneHands: typeof detectedRaw = [];
        const rightZoneHands: typeof detectedRaw = [];

        detectedRaw.forEach((h) => {
          // 若某側玩家正處於捏合拖曳器材中，沿著連續軌跡維持其原側 1P/2P 身分，直到鬆手為止
          const prev0 = this.smoothCoords[0];
          const prev1 = this.smoothCoords[1];
          const distTo0 = prev0 ? Math.hypot(h.rawX - prev0.x, h.rawY - prev0.y) : 999;
          const distTo1 = prev1 ? Math.hypot(h.rawX - prev1.x, h.rawY - prev1.y) : 999;

          if (this.pinchStates[0] && distTo0 < 0.20 && distTo0 < distTo1) {
            leftZoneHands.push(h);
          } else if (this.pinchStates[1] && distTo1 < 0.20 && distTo1 < distTo0) {
            rightZoneHands.push(h);
          } else if (h.personAnchorX < 0.5) {
            // 畫面左半邊偵測到的人與手 -> 固定為 1P
            leftZoneHands.push(h);
          } else {
            // 畫面右半邊偵測到的人與手 -> 固定為 2P
            rightZoneHands.push(h);
          }
        });

        // 從左半部候選手中選出 1P (handId = 0) 的主手（優先選正在捏合或最靠近上一幀位置的手）
        const pickBestHandForSlot = (candidates: typeof detectedRaw, slotId: number) => {
          if (candidates.length === 0) return null;
          if (candidates.length === 1) return candidates[0];
          const prev = this.smoothCoords[slotId];
          return candidates.slice().sort((a, b) => {
            const aPinch = a.minPinchDist < a.releaseThreshold ? 1 : 0;
            const bPinch = b.minPinchDist < b.releaseThreshold ? 1 : 0;
            if (aPinch !== bPinch) return bPinch - aPinch;
            if (prev) {
              const dA = Math.hypot(a.rawX - prev.x, a.rawY - prev.y);
              const dB = Math.hypot(b.rawX - prev.x, b.rawY - prev.y);
              return dA - dB;
            }
            return a.rawY - b.rawY;
          })[0];
        };

        const p1Hand = pickBestHandForSlot(leftZoneHands, 0);
        const p2Hand = pickBestHandForSlot(rightZoneHands, 1);

        if (p1Hand) assignedHands.push({ handId: 0, hData: p1Hand });
        if (p2Hand) assignedHands.push({ handId: 1, hData: p2Hand });
      } else {
        // 單人模式 (1P)：全畫面皆為 1P，最多取前 2 隻手作為主副手
        const sortedSingle = detectedRaw.slice(0, 2).sort((a, b) => a.personAnchorX - b.personAnchorX);
        sortedSingle.forEach((hData, idx) => {
          assignedHands.push({ handId: idx, hData });
        });
      }

      assignedHands.forEach(({ handId, hData }) => {
        this.lastSeen.set(handId, now);
        const isP1 = !this.isMultiplayerMode || handId === 0;
        const color = isP1 ? '#3182CE' : '#E07A5F';
        const accentColor = isP1 ? '#63B3ED' : '#F6AD55';

        let label = isP1 ? '1P 救護員' : '2P 救護員';
        if (!this.isMultiplayerMode && assignedHands.length > 1) {
          label = handId === 0 ? '1P (左手)' : '1P (右手)';
        }

        // 靈敏且防誤觸的遲滯捏合狀態切換
        const wasPinching = this.pinchStates[handId] || false;
        if (!wasPinching) {
          if (hData.minPinchDist < hData.pinchThreshold) {
            this.pinchStates[handId] = true;
          }
        } else {
          if (hData.minPinchDist > hData.releaseThreshold) {
            this.pinchStates[handId] = false;
          }
        }

        const isPinching = this.pinchStates[handId];

        // 靈敏且平滑的 0.55 EMA 追蹤 (無延遲感，精準對位)
        if (!this.smoothCoords[handId]) {
          this.smoothCoords[handId] = { x: hData.rawX, y: hData.rawY };
        }
        const alpha = 0.55;
        this.smoothCoords[handId].x = this.smoothCoords[handId].x * (1 - alpha) + hData.rawX * alpha;
        this.smoothCoords[handId].y = this.smoothCoords[handId].y * (1 - alpha) + hData.rawY * alpha;

        const screenX = this.smoothCoords[handId].x * w;
        const screenY = this.smoothCoords[handId].y * h;

        activeHands.push({
          id: handId,
          label,
          color,
          accentColor,
          isPinching,
          pinchDistance: hData.minPinchDist,
          cursorScreenX: screenX,
          cursorScreenY: screenY,
          cursorNormX: this.smoothCoords[handId].x,
          cursorNormY: this.smoothCoords[handId].y,
          landmarks: hData.landmarks
        });

        // 繪製該玩家之全螢幕手部骨架
        this.drawSingleHandSkeleton(hData.landmarks, handId, isPinching, color, accentColor, label, w, h);
      });
    }

    const temporarilyMissing: number[] = [];
    for (const [id, timestamp] of this.lastSeen) {
      if (activeHands.some(hand => hand.id === id)) continue;
      if (now - timestamp < 180) {
        temporarilyMissing.push(id);
      } else {
        this.lastSeen.delete(id);
        delete this.smoothCoords[id];
        delete this.pinchStates[id];
      }
    }
    this.currentMultiState = {
      temporarilyMissing,
      handsCount: activeHands.length,
      hands: activeHands
    };

    if (this.onStateChangeCallback) {
      this.onStateChangeCallback(this.currentMultiState);
    }
  }

  // 繪製雙人模式左右半屏偵測分區中線與提示 (左半畫面 = 1P / 右半畫面 = 2P)
  private drawZoneDivider(w: number, h: number) {
    if (!this.ctx) return;
    const midX = w / 2;

    this.ctx.save();

    // 中央柔和虛線分界
    this.ctx.beginPath();
    this.ctx.setLineDash([8, 8]);
    this.ctx.moveTo(midX, 72);
    this.ctx.lineTo(midX, h - 200);
    this.ctx.strokeStyle = 'rgba(255, 253, 249, 0.45)';
    this.ctx.lineWidth = 2;
    this.ctx.stroke();
    this.ctx.setLineDash([]);

    // 中央分區小膠囊標籤
    const badgeY = h - 222;
    if (badgeY > 140) {
      // 左側 1P 區標籤
      this.ctx.fillStyle = 'rgba(79, 148, 196, 0.82)';
      this.ctx.beginPath();
      this.ctx.roundRect(midX - 118, badgeY - 12, 110, 24, 12);
      this.ctx.fill();
      this.ctx.strokeStyle = '#463529';
      this.ctx.lineWidth = 1.5;
      this.ctx.stroke();

      // 右側 2P 區標籤
      this.ctx.fillStyle = 'rgba(235, 106, 91, 0.82)';
      this.ctx.beginPath();
      this.ctx.roundRect(midX + 8, badgeY - 12, 110, 24, 12);
      this.ctx.fill();
      this.ctx.strokeStyle = '#463529';
      this.ctx.lineWidth = 1.5;
      this.ctx.stroke();

      this.ctx.fillStyle = '#FFFDF9';
      this.ctx.font = '900 11px "Zen Maru Gothic", sans-serif';
      this.ctx.textAlign = 'center';
      this.ctx.textBaseline = 'middle';
      this.ctx.fillText('◀ 左側畫面：1P', midX - 63, badgeY);
      this.ctx.fillText('右側畫面：2P ▶', midX + 63, badgeY);
    }

    this.ctx.restore();
  }

  // 繪製單手骨架（文青半透明細緻線條）
  private drawSingleHandSkeleton(
    landmarks: any[],
    handIdx: number,
    isPinching: boolean,
    mainColor: string,
    accentColor: string,
    label: string,
    w: number,
    h: number
  ) {
    if (!this.ctx) return;

    const CONNECTIONS = [
      [0,1],[1,2],[2,3],[3,4],
      [0,5],[5,6],[6,7],[7,8],
      [5,9],[9,10],[10,11],[11,12],
      [9,13],[13,14],[14,15],[15,16],
      [13,17],[17,18],[18,19],[19,20],[0,17]
    ];

    this.ctx.save();
    this.ctx.lineWidth = 3;
    this.ctx.strokeStyle = isPinching ? accentColor : mainColor;
    this.ctx.lineCap = 'round';
    this.ctx.lineJoin = 'round';
    this.ctx.globalAlpha = 0.8;

    // 骨架連線
    CONNECTIONS.forEach(([i, j]) => {
      const p1 = landmarks[i];
      const p2 = landmarks[j];
      const x1 = (1 - p1.x) * w;
      const y1 = p1.y * h;
      const x2 = (1 - p2.x) * w;
      const y2 = p2.y * h;

      this.ctx!.beginPath();
      this.ctx!.moveTo(x1, y1);
      this.ctx!.lineTo(x2, y2);
      this.ctx!.stroke();
    });

    // 關節點
    landmarks.forEach((p, idx) => {
      const x = (1 - p.x) * w;
      const y = p.y * h;
      this.ctx!.beginPath();
      if (idx === 4 || idx === 8) {
        // 食指與大拇指
        this.ctx!.arc(x, y, isPinching ? 9 : 7, 0, Math.PI * 2);
        this.ctx!.fillStyle = isPinching ? accentColor : '#FAF5FF';
        this.ctx!.fill();
        this.ctx!.strokeStyle = mainColor;
        this.ctx!.lineWidth = 2.5;
        this.ctx!.stroke();
      } else {
        this.ctx!.arc(x, y, 4, 0, Math.PI * 2);
        this.ctx!.fillStyle = '#FFFFFF';
        this.ctx!.fill();
        this.ctx!.strokeStyle = mainColor;
        this.ctx!.lineWidth = 1.5;
        this.ctx!.stroke();
      }
    });

    // 捏合虛線指示
    const thumbX = (1 - landmarks[4].x) * w;
    const thumbY = landmarks[4].y * h;
    const indexX = (1 - landmarks[8].x) * w;
    const indexY = landmarks[8].y * h;


    this.ctx.beginPath();
    this.ctx.setLineDash([4, 4]);
    this.ctx.moveTo(thumbX, thumbY);
    this.ctx.lineTo(indexX, indexY);
    this.ctx.strokeStyle = isPinching ? accentColor : '#CBD5E0';
    this.ctx.lineWidth = 2;
    this.ctx.stroke();
    this.ctx.setLineDash([]);

    this.ctx.restore();
  }

  public getMultiState(): MultiHandGestureState {
    return this.currentMultiState;
  }
}
