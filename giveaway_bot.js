// giveaway_bot.js
const {
    Client,
    GatewayIntentBits,
    EmbedBuilder,
    Partials,
    Events,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    TextInputBuilder,
    TextInputStyle,
    MessageFlags,
    PermissionFlagsBits
} = require('discord.js');
const { MongoClient } = require('mongodb'); 
const { createClient } = require('@supabase/supabase-js');
const http = require('http');
require('dotenv').config(); // 📂 [추가] .env 파일 지원

const BOT_TOKEN = process.env.BOT_TOKEN;
const MONGO_URI = process.env.MONGO_URI;

// [추가] Supabase 설정
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const ORDER_CHANNEL_ID = process.env.ORDER_CHANNEL_ID;
const TIMEOUT_CHANNEL_ID = process.env.TIMEOUT_CHANNEL_ID;

console.log('🛠️ [DEBUG] 환경변수 로드 상태:');
console.log(`- SUPABASE_URL: ${SUPABASE_URL ? '✅ 설정됨' : '❌ 미설정'}`);
console.log(`- SUPABASE_SERVICE_ROLE_KEY: ${SUPABASE_SERVICE_ROLE_KEY ? '✅ 설정됨' : '❌ 미설정'}`);
console.log(`- ORDER_CHANNEL_ID: ${ORDER_CHANNEL_ID ? '✅ 설정됨' : '❌ 미설정'}`);
console.log(`- TIMEOUT_CHANNEL_ID: ${TIMEOUT_CHANNEL_ID ? '✅ 설정됨' : '❌ 미설정'}`);
console.log(`- BOT_TOKEN: ${BOT_TOKEN ? '✅ 설정됨' : '❌ 미설정'}`);
console.log(`- MONGO_URI: ${MONGO_URI ? '✅ 설정됨' : '❌ 미설정'}`);

const supabase = (SUPABASE_URL && SUPABASE_SERVICE_ROLE_KEY) 
    ? createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) 
    : null;

const client = new Client({
    intents: [
        GatewayIntentBits.Guilds,
        GatewayIntentBits.GuildMessages,
        GatewayIntentBits.MessageContent,
    ],
    partials: [Partials.Message, Partials.Channel],
});

let dbClient;
let eventCollection;
let participantCollection;
const countRefreshTimers = new Map();
const COUNT_REFRESH_DELAY_MS = 3000;
let historyCollection; // 📂 [추가] 추첨 기록을 저장할 새 컬렉션 변수

async function connectToDatabase() {
    try {
        if (!MONGO_URI) throw new Error("환경변수 MONGO_URI가 설정되지 않았습니다.");
        dbClient = new MongoClient(MONGO_URI);
        await dbClient.connect();
        const db = dbClient.db('GiveawayBotDB'); 
        eventCollection = db.collection('active_events'); 
        participantCollection = db.collection('event_participants');
        historyCollection = db.collection('draw_history'); // 📂 draw_history 테이블 활성화
        await participantCollection.createIndex({ eventId: 1, userId: 1 }, { unique: true });
        await migrateEmbeddedParticipants();
        console.log('🌐 MongoDB Atlas 클라우드 데이터베이스 연동 완료!');
    } catch (err) {
        console.error('❌ DB 연결 중 치명적인 오류 발생:', err);
        process.exit(1); 
    }
}

async function migrateEmbeddedParticipants() {
    const cursor = eventCollection.find({ participants: { $exists: true } });
    for await (const event of cursor) {
        const oldList = Array.isArray(event.participants) ? event.participants : [];
        if (oldList.length) {
            const docs = oldList.map(p => ({ eventId: event._id, userId: String(p.id), nickname: p.nickname || 'Unknown' }));
            try {
                await participantCollection.insertMany(docs, { ordered: false });
            } catch (err) {
                if (err.code !== 11000 && !err.writeErrors?.every(e => e.code === 11000)) throw err;
            }
        }
        const participantCount = await participantCollection.countDocuments({ eventId: event._id });
        await eventCollection.updateOne({ _id: event._id }, { $set: { participantCount }, $unset: { participants: '' } });
    }
}

function scheduleCountRefresh(message, eventId) {
    if (countRefreshTimers.has(eventId)) return;
    const timer = setTimeout(async () => {
        countRefreshTimers.delete(eventId);
        try {
            const exists = await eventCollection.findOne({ _id: eventId }, { projection: { _id: 1 } });
            if (exists) {
                const participantCount = await participantCollection.countDocuments({ eventId });
                await updateEventEmbed(message, { participantCount });
            }
        } catch (err) {
            console.error(`[GIVEAWAY] 참여 인원 표시 갱신 실패 (${eventId}):`, err);
        }
    }, COUNT_REFRESH_DELAY_MS);
    timer.unref?.();
    countRefreshTimers.set(eventId, timer);
}

// [추가] 주문 알림 처리 함수
async function handleOrderNotification(order) {
    try {
        if (!ORDER_CHANNEL_ID) return console.warn('⚠️ ORDER_CHANNEL_ID가 설정되지 않아 주문 알림을 보낼 수 없습니다.');
        
        const channel = await client.channels.fetch(ORDER_CHANNEL_ID).catch(() => null);
        if (!channel) return console.error('❌ 주문 알림 채널을 찾을 수 없습니다.');

        // [추가] 주문 상품 목록 포맷팅
        let itemsDisplay = order.items_summary || '없음';
        if (order.order_items && Array.isArray(order.order_items)) {
            itemsDisplay = order.order_items
                .map(item => `• ${item.name} (${item.quantity}개)`)
                .join('\n');
        }

        const embed = new EmbedBuilder()
            .setColor('#0099ff')
            .setTitle(`🔔 새로운 주문 접수 (No. ${order.order_no})`)
            .addFields(
                { name: '주문자', value: order.buyer_name || '알 수 없음', inline: true },
                { name: '입금자명', value: order.depositor_name || order.buyer_name || '알 수 없음', inline: true },
                { name: '결제 금액', value: `${order.total_amount?.toLocaleString()}원`, inline: true },
                { name: '연락처', value: order.phone || '없음', inline: true },
                { name: '주문 상품', value: itemsDisplay },
                { name: '메모', value: order.memo || '없음' }
            )
            .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`order_confirm:${order.id}`)
                .setLabel('입금 확인 (결제 완료)')
                .setStyle(ButtonStyle.Success),
            new ButtonBuilder()
                .setCustomId(`order_cancel:${order.id}`)
                .setLabel('주문 취소')
                .setStyle(ButtonStyle.Danger)
        );

        await channel.send({ embeds: [embed], components: [row] });
        console.log(`✅ 주문 알림 전송 완료: ${order.order_no}`);
    } catch (err) {
        console.error('❌ 주문 알림 발송 중 오류:', err);
    }
}

const EVENT_COMMAND = {
    name: '이벤트',
    description: '새로운 이벤트를 생성합니다.',
    dm_permission: false, 
    default_member_permissions: "8", 
    options: [
        {
            name: '이벤트제목',
            description: '이벤트의 제목을 입력하세요.',
            type: 3, 
            required: true,
        }
    ],
};

client.once(Events.ClientReady, async () => {
    console.log(`✅ 봇 로그인 완료: ${client.user.tag}`);
    await client.application.commands.set([EVENT_COMMAND]);
    await connectToDatabase(); 

    // [추가] Supabase Realtime 리스너 설정
    if (supabase) {
        console.log('🔗 Supabase Realtime 연결 시도 중...');
        const ordersChannel = supabase.channel('orders_channel');
        
        ordersChannel
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'orders' }, payload => {
                console.log('📦 [DEBUG] Supabase INSERT 감지됨!');
                console.log('- Payload:', JSON.stringify(payload, null, 2));
                handleOrderNotification(payload.new);
            })
            .subscribe((status, err) => {
                console.log(`📡 [DEBUG] Supabase Realtime 구독 상태: ${status}`);
                if (err) {
                    console.error('❌ [DEBUG] Supabase 구독 오류:', err);
                }
                if (status === 'SUBSCRIBED') {
                    console.log('✅ [DEBUG] 주문 알림 수신 대기 중... (public.orders table)');
                }
                if (status === 'CHANNEL_ERROR') {
                    console.error('❌ [DEBUG] 채널 에러 발생! Supabase Dashboard에서 "Realtime"이 활성화되어 있는지 확인하세요.');
                }
            });
    } else {
        console.warn('⚠️ Supabase 설정이 없어 Realtime 기능을 사용할 수 없습니다.');
    }
});

client.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.guild) {
        if (interaction.isRepliable()) {
            return interaction.reply({ content: '❌ 이 명령어는 디스코드 서버 내 채널에서만 사용할 수 있습니다.', flags: [MessageFlags.Ephemeral] });
        }
        return;
    }

    if (interaction.isChatInputCommand() && interaction.commandName === '이벤트') {
        if (!interaction.memberPermissions?.has('Administrator')) {
            return interaction.reply({ content: '⚠️ 이 명령어는 서버 관리자만 사용할 수 있습니다.', flags: [MessageFlags.Ephemeral] });
        }
    }

    // [A] /이벤트 명령어 입력 -> 모달창 출력
    if (interaction.isChatInputCommand() && interaction.commandName === '이벤트') {
        const title = interaction.options.getString('이벤트제목');
        const modal = new ModalBuilder()
            .setCustomId(`event_create_modal:${title}`)
            .setTitle('이벤트 상세 내용 입력');

        const contentInput = new TextInputBuilder()
            .setCustomId('event_content')
            .setLabel('이벤트 내용을 적어주세요 (줄바꿈 가능)')
            .setStyle(TextInputStyle.Paragraph)
            .setRequired(true);

        modal.addComponents(new ActionRowBuilder().addComponents(contentInput));
        await interaction.showModal(modal);
        return;
    }

    // [B] 모달 제출 -> 클라우드 DB에 이벤트 생성
    if (interaction.isModalSubmit() && interaction.customId.startsWith('event_create_modal:')) {
        const title = interaction.customId.split(':')[1];
        const content = interaction.fields.getTextInputValue('event_content');

        await interaction.deferReply();

        const embed = new EmbedBuilder()
            .setColor('#5865F2')
            .setTitle(`[진행중] ${title}`)
            .setDescription(`━━━━━━━━━━━━━━━━━━━━━━\n\n${content}\n\n━━━━━━━━━━━━━━━━━━━━━━`)
            .addFields({ name: '참여 현황', value: '현재 참여자 수: **0명**' })
            .setTimestamp();

        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId('btn_join').setLabel('참여하기').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId('btn_cancel').setLabel('참여취소').setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId('btn_draw').setLabel('추첨하기').setStyle(ButtonStyle.Primary)
        );

        const msg = await interaction.editReply({ embeds: [embed], components: [row] });

        await eventCollection.insertOne({
            _id: msg.id, 
            creatorId: interaction.user.id,
            title: title,
            content: content,
            participantCount: 0,
            createdAt: new Date()
        });
        return;
    }

    // [C] 버튼 컴포넌트 상호작용
    if (interaction.isButton()) {
        // [추가] 주문 확인 버튼 처리
        if (interaction.customId.startsWith('order_confirm:')) {
            const orderId = interaction.customId.split(':')[1];
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

            try {
                // 관리자 페이지와 동일하게 status를 'completed'로 변경하고 취소 사유를 비웁니다.
                const { error } = await supabase
                    .from('orders')
                    .update({ status: 'completed', cancel_reason: null })
                    .eq('id', orderId);

                if (error) throw error;

                const originalEmbed = interaction.message.embeds[0];
                const orderNo = originalEmbed.title.match(/No\. (ORD-[\d-]+)/)?.[1] || "알 수 없음";
                
                // 관리자 페이지 UI와 동일하게 제목 및 색상 변경
                const updatedEmbed = EmbedBuilder.from(originalEmbed)
                    .setTitle(`✅ 결제 완료 (No. ${orderNo})`)
                    .setColor('#1E40AF') // 관리자 페이지 completed 색상
                    .setFields(originalEmbed.fields);
                
                await interaction.message.edit({ embeds: [updatedEmbed], components: [] });
                await interaction.editReply({ content: `✅ 주문(No. ${orderNo})이 '결제 완료' 상태로 변경되었습니다.` });
                console.log(`[COMPLETED] 주문 결제 완료 처리됨: ${orderNo}`);
            } catch (err) {
                console.error('입금 확인 처리 중 오류:', err);
                await interaction.editReply({ content: '❌ 처리 중 오류가 발생했습니다. DB 연결을 확인해주세요.' });
            }
            return;
        }

        // [추가] 주문 취소 버튼 처리 (모달 띄우기)
        if (interaction.customId.startsWith('order_cancel:')) {
            const orderId = interaction.customId.split(':')[1];
            const modal = new ModalBuilder()
                .setCustomId(`order_cancel_modal:${orderId}`)
                .setTitle('주문 취소 사유 입력');

            const reasonInput = new TextInputBuilder()
                .setCustomId('cancel_reason')
                .setLabel('취소 사유를 입력해주세요')
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('예: 재고 부족, 입금 미확인 등')
                .setRequired(true);

            modal.addComponents(new ActionRowBuilder().addComponents(reasonInput));
            await interaction.showModal(modal);
            return;
        }

        const eventId = interaction.message.id;
        const userId = interaction.user.id;

        if (interaction.customId === 'btn_join') {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            try {
                const activeEvent = await eventCollection.findOne({ _id: eventId }, { projection: { _id: 1 } });
                if (!activeEvent) return interaction.editReply({ content: '존재하지 않거나 종료된 이벤트입니다.' });
                try {
                    await participantCollection.insertOne({ eventId, userId, nickname: interaction.member?.nickname || interaction.user.globalName || interaction.user.username, joinedAt: new Date() });
                } catch (err) {
                    if (err.code === 11000) return interaction.editReply({ content: '이미 이 이벤트에 참여하셨습니다.' });
                    throw err;
                }
                scheduleCountRefresh(interaction.message, eventId);
                return interaction.editReply({ content: '이벤트 참여가 완료되었습니다.' });
            } catch (err) {
                console.error(`[GIVEAWAY] 참여 처리 실패 (${eventId}/${userId}):`, err);
                return interaction.editReply({ content: '참여 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' });
            }
        }

        if (interaction.customId === 'btn_cancel') {
            await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
            try {
                const result = await participantCollection.deleteOne({ eventId, userId });
                if (!result.deletedCount) return interaction.editReply({ content: '참여 중인 상태가 아닙니다.' });
                scheduleCountRefresh(interaction.message, eventId);
                return interaction.editReply({ content: '이벤트 참여를 취소했습니다.' });
            } catch (err) {
                console.error(`[GIVEAWAY] 참여 취소 실패 (${eventId}/${userId}):`, err);
                return interaction.editReply({ content: '취소 처리 중 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' });
            }
        }

        if (interaction.customId !== 'btn_draw' && !interaction.deferred && !interaction.replied) await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        const eventData = await eventCollection.findOne({ _id: eventId });
        if (!eventData) return interaction.deferred ? interaction.editReply({ content: '존재하지 않거나 종료된 이벤트입니다.' }) : interaction.reply({ content: '존재하지 않거나 종료된 이벤트입니다.', flags: [MessageFlags.Ephemeral] });

        if (interaction.customId === 'btn_draw') {
            if (eventData.creatorId !== userId) {
                return interaction.reply({ content: '이 버튼은 이벤트를 주최한 관리자만 누를 수 있습니다.', flags: [MessageFlags.Ephemeral] });
            }
            if ((await participantCollection.countDocuments({ eventId })) === 0) {
                return interaction.reply({ content: '참여자가 없어 추첨을 진행할 수 없습니다.', flags: [MessageFlags.Ephemeral] });
            }

            const drawModal = new ModalBuilder()
                .setCustomId(`draw_modal:${eventId}`)
                .setTitle('이벤트 랜덤 추첨 설정');

            const countInput = new TextInputBuilder()
                .setCustomId('draw_count')
                .setLabel('추첨할 인원수를 적어주세요')
                .setStyle(TextInputStyle.Short)
                .setPlaceholder('예: 3')
                .setRequired(true);

            const msgInput = new TextInputBuilder()
                .setCustomId('draw_msg')
                .setLabel('당첨자에게 보낼 DM 안내 메시지')
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('상품목록: 무슨쿠폰\n유효기간: 언제까지')
                .setRequired(true);

            const itemsInput = new TextInputBuilder()
                .setCustomId('draw_items')
                .setLabel('선물 코드 목록 (줄바꿈으로 구분)')
                .setStyle(TextInputStyle.Paragraph)
                .setPlaceholder('abc12312\nsdfsdf122\ndsdfas123')
                .setRequired(true);

            drawModal.addComponents(
                new ActionRowBuilder().addComponents(countInput),
                new ActionRowBuilder().addComponents(msgInput),
                new ActionRowBuilder().addComponents(itemsInput)
            );

            await interaction.showModal(drawModal);
            return;
        }
    }

    // [D] 추첨 처리 및 DM 발송 + 💾 영구 히스토리 백업 기능 추가
    if (interaction.isModalSubmit() && interaction.customId.startsWith('draw_modal:')) {
        const eventId = interaction.customId.split(':')[1];
        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });
        const eventData = await eventCollection.findOne({ _id: eventId });

        if (!eventData) {
            return interaction.editReply({ content: '이벤트를 찾을 수 없습니다.' });
        }

        if (eventData.creatorId !== interaction.user.id) {
            return interaction.editReply({ content: '이 추첨은 이벤트 주최자만 진행할 수 있습니다.' });
        }

        const countText = interaction.fields.getTextInputValue('draw_count');
        const drawCount = parseInt(countText.trim(), 10);
        const dmTemplate = interaction.fields.getTextInputValue('draw_msg');
        const itemsText = interaction.fields.getTextInputValue('draw_items');

        const itemCodes = itemsText.split('\n').map(line => line.trim()).filter(line => line.length > 0);

        if (isNaN(drawCount) || drawCount <= 0) {
            return interaction.editReply({ content: '추첨 인원수는 올바른 숫자여야 합니다.' });
        }
        if (itemCodes.length !== drawCount) {
            return interaction.editReply({ content: `수량이 일치하지 않습니다.\n(입력한 추첨 인원: ${drawCount}명 / 입력된 상품 코드 개수: ${itemCodes.length}개)` });
        }
        const participantCount = await participantCollection.countDocuments({ eventId });
        if (participantCount < drawCount) {
            return interaction.editReply({ content: `참여자 수(${participantCount}명)가 뽑을 인원수(${drawCount}명)보다 적습니다.` });
        }

        const winners = await participantCollection.aggregate([
            { $match: { eventId } },
            { $sample: { size: drawCount } },
            { $project: { _id: 0, id: '$userId', nickname: 1 } }
        ]).toArray();
        const successReport = [];
        const failReport = [];
        const dbHistoryRecords = []; // DB 백업용 배열 생성

        for (let i = 0; i < winners.length; i++) {
            const winner = winners[i];
            const assignedCode = itemCodes[i];
            const fullDMMessage = `**${eventData.title}** 당첨을 축하드립니다!\n\n${dmTemplate}\n\n**쿠폰코드:** \`${assignedCode}\``;

            let isSuccess = true;

            try {
                const targetUser = await client.users.fetch(winner.id);
                await targetUser.send(fullDMMessage);
                successReport.push(`✅ **${winner.nickname}** (<@${winner.id}>)`);
                await new Promise(resolve => setTimeout(resolve, 200)); 
            } catch (err) {
                console.error(`DM 발송 실패 (${winner.nickname}):`, err);
                failReport.push(`❌ **${winner.nickname}** (<@${winner.id}>) ➡️ 미발송 코드: \`${assignedCode}\``);
                isSuccess = false;
            }

            // 💾 유저별 매칭 결과 객체 빌드
            dbHistoryRecords.push({
                userId: winner.id,
                nickname: winner.nickname,
                providedCode: assignedCode,
                status: isSuccess ? "SUCCESS" : "FAILED"
            });
        }

        // 💾 [DB 기록] 완전히 파기하기 전, draw_history 컬렉션에 전체 매칭 테이블 아카이브 저장
        await historyCollection.insertOne({
            eventId: eventId,
            eventTitle: eventData.title,
            drawDate: new Date(),
            results: dbHistoryRecords
        });

        const resultEmbed = new EmbedBuilder()
            .setColor('#ED4245')
            .setTitle(`[당첨자 발표] ${eventData.title}`)
            .setDescription(`총 **${drawCount}명**의 당첨자에게 개별 코드가 DM으로 발송되었습니다.\n\n### 당첨자 목록\n${winners.map(w => `• ${w.nickname}`).join('\n')}`)
            .setTimestamp();

        const targetMsg = await interaction.channel.messages.fetch(eventId).catch(() => null);
        if (targetMsg) {
            const closedEmbed = EmbedBuilder.from(targetMsg.embeds[0])
                .setTitle(`[종료됨] ${eventData.title}`)
                .setColor('#747F8D');
            await targetMsg.edit({ embeds: [closedEmbed], components: [] });
        }

        await eventCollection.deleteOne({ _id: eventId });
        await participantCollection.deleteMany({ eventId });
        await interaction.channel.send({ embeds: [resultEmbed] });
        
        let reportContent = `### 봇 DM 전송 최종 결과 리포트\n• 총 추첨 인원: ${drawCount}명\n• 발송 성공: ${successReport.length}명 / 발송 실패: ${failReport.length}명\n\n`;
        if (successReport.length > 0) reportContent += `**[전송 성공 명단]**\n${successReport.join('\n')}\n\n`;
        if (failReport.length > 0) {
            reportContent += `**[전송 실패 명단 및 유실 방지 코드 목록]**\n${failReport.join('\n')}\n*(이 내용은 데이터베이스 기록(draw_history)에도 안전하게 백업되었습니다!)*`;
        } else {
            reportContent += `모두에게 정상적으로 누락 없이 DM 발송이 완료되었습니다!`;
        }

        await interaction.editReply({ content: reportContent });
        return;
    }

    // [추가] 주문 취소 모달 제출 처리
    if (interaction.isModalSubmit() && interaction.customId.startsWith('order_cancel_modal:')) {
        const orderId = interaction.customId.split(':')[1];
        const reason = interaction.fields.getTextInputValue('cancel_reason');

        await interaction.deferReply({ flags: [MessageFlags.Ephemeral] });

        try {
            // 1. 기존 주문 정보 가져오기 (재고 복구를 위해)
            const { data: order, error: fetchError } = await supabase
                .from('orders')
                .select('*')
                .eq('id', orderId)
                .single();

            if (fetchError) throw fetchError;

            // 2. 재고 복구 로직 (이미 취소된 상태가 아닐 때만)
            if (order.status !== 'cancelled') {
                const items = order.order_items || [];
                for (const item of items) {
                    try {
                        const { data: prod, error: pError } = await supabase
                            .from('products')
                            .select('inventory, status')
                            .eq('id', item.id)
                            .single();
                        
                        if (!pError && prod) {
                            const restoredInventory = (prod.inventory || 0) + item.quantity;
                            const updateData = { inventory: restoredInventory };
                            if (prod.status === 'sold_out' && restoredInventory > 0) {
                                updateData.status = 'on_sale';
                            }
                            await supabase.from('products').update(updateData).eq('id', item.id);
                        }
                    } catch (err) {
                        console.error(`재고 복구 실패 (상품 ID: ${item.id}):`, err);
                    }
                }
            }

            // 3. 주문 상태 업데이트
            const { error: updateError } = await supabase
                .from('orders')
                .update({ status: 'cancelled', cancel_reason: reason })
                .eq('id', orderId);

            if (updateError) throw updateError;

            // 메시지 수정 (상태 업데이트 및 버튼 제거)
            const originalEmbed = interaction.message.embeds[0];
            const orderNo = originalEmbed.title.match(/No\. (ORD-[\d-]+)/)?.[1] || "알 수 없음";
            
            const updatedEmbed = EmbedBuilder.from(originalEmbed)
                .setTitle(`❌ 주문 취소 완료 (No. ${orderNo})`)
                .setColor('#e74c3c')
                .addFields({ name: '취소 사유', value: reason });
            
            await interaction.message.edit({ embeds: [updatedEmbed], components: [] });
            await interaction.editReply({ content: `✅ 주문(No. ${orderNo})이 성공적으로 취소되었습니다.` });
        } catch (err) {
            console.error('주문 취소 처리 중 오류:', err);
            await interaction.editReply({ content: '❌ 취소 처리 중 오류가 발생했습니다.' });
        }
        return;
    }
});

// [추가] 지정 채널 메시지 감지: 비관리자 대상 1시간 타임아웃 및 메시지 삭제 처리
client.on(Events.MessageCreate, async (message) => {
    try {
        // 서버 채널이 아니거나 봇 메시지인 경우 무시
        if (!message.guild || message.author.bot) return;

        // 환경변수 TIMEOUT_CHANNEL_ID가 설정되어 있지 않으면 무시
        if (!TIMEOUT_CHANNEL_ID) return;

        // 콤마(,)로 구분된 복수 채널 ID 지원
        const targetChannelIds = TIMEOUT_CHANNEL_ID.split(',').map(id => id.trim());
        if (!targetChannelIds.includes(message.channel.id)) return;

        // 멤버 객체 확인
        const member = message.member || await message.guild.members.fetch(message.author.id).catch(() => null);
        if (!member) return;

        // 관리자 권한을 가진 인원은 제외
        if (member.permissions.has(PermissionFlagsBits.Administrator) || member.permissions.has('Administrator')) {
            return;
        }

        // 1. 작성된 채팅 메시지 삭제
        await message.delete().catch(err => console.error('❌ [타임아웃 기능] 메시지 삭제 실패:', err));

        // 2. 해당 인원에게 1시간 타임아웃 부여 (60분 * 60초 * 1000ms = 3,600,000ms)
        const ONE_HOUR_MS = 60 * 60 * 1000;
        await member.timeout(ONE_HOUR_MS, '지정 채널 채팅 입력 금지 규정 위반 (1시간 타임아웃)').catch(err => {
            console.error(`❌ [타임아웃 기능] ${member.user.tag} 타임아웃 부여 실패:`, err.message);
        });

        console.log(`🚨 [타임아웃 적용] 채널(${message.channel.id})에서 ${member.user.tag}(${member.id}) 님이 채팅을 작성하여 1시간 타임아웃 부여 및 메시지 삭제를 완료했습니다.`);
    } catch (err) {
        console.error('❌ 타임아웃 채널 이벤트 처리 중 오류:', err);
    }
});

async function updateEventEmbed(message, eventData) {
    const participantCount = eventData ? (eventData.participantCount || 0) : 0;
    const updatedEmbed = EmbedBuilder.from(message.embeds[0])
        .setFields({ name: '참여 현황', value: `현재 참여자 수: **${participantCount}명**` });
    await message.edit({ embeds: [updatedEmbed] });
}

if (!BOT_TOKEN) {
    console.error("❌ 치명적 에러: 환경변수 BOT_TOKEN이 없습니다.");
    process.exit(1);
}
client.login(BOT_TOKEN);

// 📡 렌더(Render) 타임아웃 방지용 가짜 웹 서버 활성화 (꼼수 코드)
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('봇이 정상 작동 중입니다!');
}).listen(PORT, () => {
    console.log(`📡 렌더 타임아웃 방지용 가짜 웹 서버가 ${PORT}번 포트에서 열렸습니다.`);
});
