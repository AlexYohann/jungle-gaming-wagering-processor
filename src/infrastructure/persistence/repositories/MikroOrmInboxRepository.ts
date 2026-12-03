import type { EntityManager } from '@mikro-orm/postgresql';
import type { InboxRepository } from '../../../application/ports/repositories';
import type { InboxMessage } from '../../../domain/messaging/InboxMessage';

export class MikroOrmInboxRepository implements InboxRepository {
  constructor(private readonly em: EntityManager) {}

  async tryReceive(message: InboxMessage): Promise<boolean> {
    const rows = await this.em.execute<{ message_id: string }[]>(
      `insert into inbox_messages (consumer_name, message_id, payload_hash, received_at)
       values (?, ?, ?, ?)
       on conflict (consumer_name, message_id) do nothing
       returning message_id`,
      [message.consumerName, message.messageId, message.payloadHash, message.receivedAt],
    );
    return rows.length === 1;
  }

  async markProcessed(message: InboxMessage): Promise<void> {
    if (message.processedAt === undefined) {
      throw new Error(`Inbox message ${message.messageId} is not processed yet`);
    }
    await this.em.execute(
      'update inbox_messages set processed_at = ? where consumer_name = ? and message_id = ?',
      [message.processedAt, message.consumerName, message.messageId],
    );
  }
}
