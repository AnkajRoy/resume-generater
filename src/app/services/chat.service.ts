import { Injectable, inject, signal } from '@angular/core';
import { SupabaseService } from './supabase.service';
import Peer from 'peerjs';

export interface ChatMessage {
  id?: string;
  userName: string;
  text: string;
  timestamp: string;
  receiver: string; // 'global' or a specific target's username
  isSystem?: boolean;
}

export interface OnlineUser {
  userName: string;
  gender: 'male' | 'female' | 'other';
  peerId?: string;
}

const MAX_CALL_PARTICIPANTS = 6;

function buildPeerId(userName: string): string {
  const safe = userName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || 'user';
  const suffix = Math.random().toString(36).substring(2, 7);
  return `ak-${safe}-${suffix}`;
}

@Injectable({
  providedIn: 'root'
})
export class ChatService {
  private supabaseService = inject(SupabaseService);

  public messages = signal<ChatMessage[]>([]);
  public onlineUsers = signal<OnlineUser[]>([]);

  // 🎥 Group-capable video call state (works for 1:1 and up to MAX_CALL_PARTICIPANTS)
  public localStream = signal<MediaStream | null>(null);
  public remoteParticipants = signal<Map<string, MediaStream>>(new Map());
  public remoteDisplayNames = signal<Map<string, string>>(new Map());
  public isIncomingCall = signal<boolean>(false);
  public isCallActive = signal<boolean>(false);
  public activeCallTarget = signal<string | null>(null);
  public incomingCallFromName = signal<string>('');
  public isMicOn = signal<boolean>(true);
  public isCamOn = signal<boolean>(true);
  public callError = signal<string>('');

  private roomChannel: any = null;
  private currentUserName = '';
  private myPeerId = '';
  private peer: any = null;

  private mediaConnections = new Map<string, any>(); // peerId -> active PeerJS MediaConnection
  private peerNameLookup = new Map<string, string>(); // peerId -> friendly display name
  private activeCallRoom: string | null = null; // 'global-call' or 'dm:<a>|<b>'
  private pendingIncomingCall: any = null;

  clearCallError() {
    this.callError.set('');
  }

  joinChatSystem(userName: string, userGender: 'male' | 'female' | 'other') {
    if (this.roomChannel || this.peer) {
      this.disconnect();
    }

    this.currentUserName = userName;
    this.myPeerId = buildPeerId(userName);
    this.messages.set([]);
    this.callError.set('');

    // PeerJS client using a sanitized unique ID so display names with spaces/symbols still work
    this.peer = new Peer(this.myPeerId);
    this.peer.on('call', (call: any) => {
      const room = call.metadata?.room;
      const fromName = call.metadata?.fromName || this.peerNameLookup.get(call.peer) || call.peer;
      this.rememberPeerName(call.peer, fromName);

      if (this.isCallActive() && this.activeCallRoom === room) {
        if (this.remoteParticipants().size + 1 >= MAX_CALL_PARTICIPANTS) {
          call.close();
          return;
        }
        // Already in this exact call room (group call growing) — join the mesh automatically.
        this.answerMediaCall(call);
      } else if (!this.isCallActive()) {
        // A fresh ring — needs explicit accept/decline.
        this.pendingIncomingCall?.close();
        this.pendingIncomingCall = call;
        this.incomingCallFromName.set(fromName);
        this.isIncomingCall.set(true);
        call.on('close', () => {
          if (this.pendingIncomingCall === call) {
            this.pendingIncomingCall = null;
            this.isIncomingCall.set(false);
            this.incomingCallFromName.set('');
          }
        });
      } else {
        // Busy in a different call room.
        call.close();
      }
    });

    this.peer.on('error', (err: any) => {
      console.error('PeerJS error:', err);
      if (err?.type === 'peer-unavailable') {
        this.callError.set('That friend is currently unavailable for video calling.');
      } else if (err?.type === 'network' || err?.type === 'server-error' || err?.type === 'socket-error') {
        this.callError.set('Video call connection issue. Please try again.');
      }
    });

    // Single master sync connection channel
    this.roomChannel = this.supabaseService.client.channel('whatsapp-lounge-room', {
      config: { presence: { key: userName } }
    });

    this.roomChannel
      .on('presence', { event: 'sync' }, () => {
        if (!this.roomChannel) return;
        const newState = this.roomChannel.presenceState();
        const usersList: OnlineUser[] = Object.keys(newState)
          .filter(name => name !== this.currentUserName) // Filter out yourself from directory lists
          .map(name => {
            const presencePreservedMetadata = newState[name]?.[0];
            const peerId = presencePreservedMetadata?.peerId;
            if (peerId) {
              this.rememberPeerName(peerId, name);
            }
            return {
              userName: name,
              gender: presencePreservedMetadata?.gender || 'other',
              peerId
            };
          });
        this.onlineUsers.set(usersList);
      })
      .on('broadcast', { event: 'private-msg' }, (payload: any) => {
        const msg = payload.payload;
        if (!msg) return;
        // Keep logs if directed globally, explicitly to me, or sent by me
        if (msg.receiver === 'global' || msg.receiver === this.currentUserName || msg.userName === this.currentUserName) {
          this.messages.update(list => [...list, msg]);
        }
      })
      .on('broadcast', { event: 'call-room-sync' }, (payload: any) => {
        const { room, action, who, peerId } = payload.payload || {};
        if (who === this.currentUserName) return;
        if (room !== this.activeCallRoom || !this.isCallActive()) return;

        const targetPeerId = peerId || who;
        if (who && targetPeerId) {
          this.rememberPeerName(targetPeerId, who);
        }

        if (action === 'joined') {
          if (this.remoteParticipants().size + 1 >= MAX_CALL_PARTICIPANTS) return;
          const stream = this.localStream();
          if (stream) this.dialPeer(targetPeerId, stream, room);
        } else if (action === 'left') {
          this.dropParticipant(targetPeerId);
        }
      })
      .subscribe(async (status: string) => {
        if (status === 'SUBSCRIBED' && this.roomChannel) {
          await this.roomChannel.track({
            online_at: new Date().toISOString(),
            gender: userGender,
            peerId: this.myPeerId
          });
        }
      });
  }

  private rememberPeerName(peerId: string, name: string) {
    if (!peerId || !name) return;
    this.peerNameLookup.set(peerId, name);
    this.remoteDisplayNames.update(map => {
      if (map.get(peerId) === name) return map;
      const next = new Map(map);
      next.set(peerId, name);
      return next;
    });
  }

  private buildRoomId(target: string): string {
    if (target === 'global') return 'global-call';
    return 'dm:' + [this.currentUserName, target].sort().join('|');
  }

  private resolveTargetPeerId(target: string): string | null {
    const friend = this.onlineUsers().find(u => u.userName === target);
    return friend?.peerId || null;
  }

  private formatMediaError(err: unknown): string {
    const name = (err as { name?: string })?.name;
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Camera or microphone permission was denied. Please allow access and try again.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'No camera or microphone was found on this device.';
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return 'Camera or microphone is already in use by another app.';
    }
    return 'Could not start video call. Please check your camera and microphone permissions.';
  }

  /** Start a 1:1 call, or start/join the shared Global Lounge group call (up to MAX_CALL_PARTICIPANTS). */
  async startOrJoinCall(target: string) {
    const room = this.buildRoomId(target);
    if (this.isCallActive()) return; // already on a call
    this.callError.set('');

    if (!navigator.mediaDevices?.getUserMedia) {
      this.callError.set('Video calling is not supported in this browser or requires a secure (HTTPS) connection.');
      return;
    }

    if (!this.peer) {
      this.callError.set('Call service is not ready yet. Please try again in a moment.');
      return;
    }

    if (target !== 'global') {
      const targetPeerId = this.resolveTargetPeerId(target);
      if (!targetPeerId) {
        this.callError.set(`${target} appears to be offline right now.`);
        return;
      }
      if (this.pendingIncomingCall) {
        this.declineIncomingCall();
      }
      await this.beginCallWithMedia(target, room, targetPeerId);
    } else {
      if (this.pendingIncomingCall) {
        this.declineIncomingCall();
      }
      await this.beginCallWithMedia('global', room, null);
    }
  }

  private async beginCallWithMedia(target: string, room: string, targetPeerId: string | null) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      this.localStream.set(stream);
      this.isMicOn.set(true);
      this.isCamOn.set(true);
      this.isCallActive.set(true);
      this.activeCallTarget.set(target);
      this.activeCallRoom = room;

      if (targetPeerId) {
        this.dialPeer(targetPeerId, stream, room);
      } else if (this.roomChannel) {
        // Announce myself in the shared room — anyone already in it will dial me back.
        this.roomChannel.send({
          type: 'broadcast',
          event: 'call-room-sync',
          payload: { room, action: 'joined', who: this.currentUserName, peerId: this.myPeerId }
        });
      }
    } catch (err) {
      console.error('Failed to capture local camera devices:', err);
      this.callError.set(this.formatMediaError(err));
      this.isCallActive.set(false);
      this.activeCallTarget.set(null);
      this.activeCallRoom = null;
    }
  }

  private dialPeer(targetPeerId: string, stream: MediaStream, room: string) {
    if (!this.peer || this.mediaConnections.has(targetPeerId)) return;
    const call = this.peer.call(targetPeerId, stream, {
      metadata: { room, fromName: this.currentUserName }
    });
    if (!call) {
      this.callError.set('Unable to connect to the other participant.');
      return;
    }
    this.wireMediaConnection(targetPeerId, call);
  }

  private answerMediaCall(call: any) {
    const stream = this.localStream();
    if (!stream) return;
    call.answer(stream);
    this.wireMediaConnection(call.peer, call);
  }

  private wireMediaConnection(peerId: string, call: any) {
    const existing = this.mediaConnections.get(peerId);
    if (existing && existing !== call) {
      existing.close();
    }
    this.mediaConnections.set(peerId, call);
    call.on('stream', (remoteStream: MediaStream) => {
      this.remoteParticipants.update(map => {
        const next = new Map(map);
        next.set(peerId, remoteStream);
        return next;
      });
    });
    call.on('close', () => this.dropParticipant(peerId));
    call.on('error', (err: any) => {
      console.error('Media connection error:', err);
      this.dropParticipant(peerId);
    });
  }

  private dropParticipant(peerId: string) {
    const conn = this.mediaConnections.get(peerId);
    if (conn) {
      this.mediaConnections.delete(peerId);
      conn.close();
    }
    this.remoteParticipants.update(map => {
      const next = new Map(map);
      next.delete(peerId);
      return next;
    });

    // Nobody left in the call — end it for me too, same as a real call app.
    if (this.isCallActive() && this.remoteParticipants().size === 0) {
      this.leaveCall();
    }
  }

  // 📞 Inbound: answer a ringing 1:1/first call
  async acceptIncomingCall() {
    const call = this.pendingIncomingCall;
    const callerName = this.incomingCallFromName();
    this.pendingIncomingCall = null;
    this.isIncomingCall.set(false);
    this.incomingCallFromName.set('');
    this.callError.set('');
    if (!call) return;

    if (!navigator.mediaDevices?.getUserMedia) {
      call.close();
      this.callError.set('Video calling is not supported in this browser or requires a secure (HTTPS) connection.');
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      const room: string | null = call.metadata?.room || null;
      this.localStream.set(stream);
      this.isMicOn.set(true);
      this.isCamOn.set(true);
      this.isCallActive.set(true);
      this.activeCallRoom = room;
      this.activeCallTarget.set(room === 'global-call' ? 'global' : (callerName || 'global'));

      this.answerMediaCall(call);
    } catch (err) {
      console.error('Could not answer call:', err);
      call.close();
      this.callError.set(this.formatMediaError(err));
      this.isCallActive.set(false);
      this.activeCallTarget.set(null);
      this.activeCallRoom = null;
    }
  }

  declineIncomingCall() {
    this.pendingIncomingCall?.close();
    this.pendingIncomingCall = null;
    this.isIncomingCall.set(false);
    this.incomingCallFromName.set('');
  }

  // 🎤 / 📷 Mute controls — just flips MediaStreamTrack.enabled, no renegotiation needed.
  toggleMic() {
    const audioTrack = this.localStream()?.getAudioTracks()[0];
    if (!audioTrack) return;
    audioTrack.enabled = !audioTrack.enabled;
    this.isMicOn.set(audioTrack.enabled);
  }

  toggleCam() {
    const videoTrack = this.localStream()?.getVideoTracks()[0];
    if (!videoTrack) return;
    videoTrack.enabled = !videoTrack.enabled;
    this.isCamOn.set(videoTrack.enabled);
  }

  /** Leave the current call (hangs up on everyone I'm connected to). */
  leaveCall() {
    const room = this.activeCallRoom;

    const conns = Array.from(this.mediaConnections.values());
    this.mediaConnections.clear();
    conns.forEach(conn => conn.close());
    this.remoteParticipants.set(new Map());

    this.localStream()?.getTracks().forEach(track => track.stop());
    this.localStream.set(null);
    this.isCallActive.set(false);
    this.activeCallTarget.set(null);
    this.isMicOn.set(true);
    this.isCamOn.set(true);
    this.activeCallRoom = null;

    if (room && this.roomChannel) {
      this.roomChannel.send({
        type: 'broadcast',
        event: 'call-room-sync',
        payload: { room, action: 'left', who: this.currentUserName, peerId: this.myPeerId }
      });
    }
  }

  broadcastMessage(text: string, receiver: string) {
    if (!this.roomChannel) return;
    const newMsg: ChatMessage = {
      id: Math.random().toString(36).substring(2, 11),
      userName: this.currentUserName,
      text: text,
      receiver: receiver,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    };

    this.messages.update(list => [...list, newMsg]);

    this.roomChannel.send({
      type: 'broadcast',
      event: 'private-msg',
      payload: newMsg
    });
  }

  disconnect() {
    if (this.pendingIncomingCall) {
      this.declineIncomingCall();
    }
    if (this.isCallActive()) {
      this.leaveCall();
    }
    if (this.roomChannel) {
      const channel = this.roomChannel;
      this.roomChannel = null;
      this.supabaseService.client.removeChannel(channel);
    }
    if (this.peer) {
      const peer = this.peer;
      this.peer = null;
      peer.destroy();
    }
    this.onlineUsers.set([]);
    this.messages.set([]);
    this.remoteDisplayNames.set(new Map());
    this.peerNameLookup.clear();
    this.isIncomingCall.set(false);
    this.incomingCallFromName.set('');
    this.activeCallTarget.set(null);
    this.callError.set('');
    this.currentUserName = '';
    this.myPeerId = '';
  }
}
