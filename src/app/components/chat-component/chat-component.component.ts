import { Component, OnDestroy, inject, signal, ViewChild, ElementRef, AfterViewChecked, computed } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { ChatService } from '../../services/chat.service';
import { SiteHeaderComponent } from '../shared/site-header/site-header.component';

@Component({
  selector: 'app-chat-component',
  standalone: true,
  imports: [CommonModule, FormsModule, SiteHeaderComponent],
  templateUrl: './chat-component.component.html',
  styleUrl: './chat-component.component.css'
})
export class ChatComponentComponent implements OnDestroy, AfterViewChecked {
  public chatService = inject(ChatService); // public so the template can read call-state signals directly
  @ViewChild('scrollContainer') private scrollContainer?: ElementRef<HTMLDivElement>;

  // Onboarding registration fields
  inputName = '';
  chosenGender: 'male' | 'female' | 'other' = 'male';

  savedUserName = signal<string | null>(null);

  // States: 'contacts' (Dashboard Directory view) or 'global' or 'username'
  activeChatTarget = signal<string>('contacts');

  onlineFriends = this.chatService.onlineUsers;

  private lastMessageCount = 0;
  private lastChatTarget = 'contacts';

  // Real-time conversation logic filter streams
  filteredMessages = computed(() => {
    const target = this.activeChatTarget();
    const me = this.savedUserName();
    return this.chatService.messages().filter(msg => {
      if (target === 'global') return msg.receiver === 'global';
      return (msg.userName === me && msg.receiver === target) ||
             (msg.userName === target && msg.receiver === me);
    });
  });

  enterChat() {
    const name = this.inputName.trim();
    if (!name) return;
    this.savedUserName.set(name);
    this.chatService.joinChatSystem(name, this.chosenGender);
    this.activeChatTarget.set('contacts'); // Load home profile deck initially
  }

  openChatWith(target: string) {
    this.activeChatTarget.set(target);
  }

  goBackToContacts() {
    this.activeChatTarget.set('contacts');
  }

  returnToActiveCall() {
    const target = this.chatService.activeCallTarget();
    if (target) {
      this.activeChatTarget.set(target);
    }
  }

  typedMessage = '';
  sendMessage() {
    const txt = this.typedMessage.trim();
    if (!txt) return;

    this.chatService.broadcastMessage(txt, this.activeChatTarget());
    this.typedMessage = '';
  }

  callTiles = computed(() => {
    const names = this.chatService.remoteDisplayNames();
    return Array.from(this.chatService.remoteParticipants().entries()).map(([peerId, stream]) => ({
      peerId,
      displayName: names.get(peerId) || peerId,
      stream
    }));
  });
  totalCallTiles = computed(() => this.callTiles().length + 1);

  initiateVideoCall() {
    this.chatService.startOrJoinCall(this.activeChatTarget());
  }

  async acceptCall() {
    await this.chatService.acceptIncomingCall();
    const target = this.chatService.activeCallTarget();
    if (target) {
      this.activeChatTarget.set(target);
    }
  }

  declineIncomingCall() {
    this.chatService.declineIncomingCall();
  }

  endCall() {
    this.chatService.leaveCall();
  }

  ngAfterViewChecked() {
    const target = this.activeChatTarget();
    const count = this.filteredMessages().length;
    if (target !== 'contacts' && (target !== this.lastChatTarget || count !== this.lastMessageCount)) {
      this.scrollToBottom();
    }
    this.lastChatTarget = target;
    this.lastMessageCount = count;
  }

  private scrollToBottom(): void {
    if (this.scrollContainer?.nativeElement) {
      const el = this.scrollContainer.nativeElement;
      el.scrollTop = el.scrollHeight;
    }
  }

  ngOnDestroy() {
    this.chatService.disconnect();
  }
}
