process.env.NODE_TLS_REJECT_UNAUTHORIZED = '0';

const {
  Client,
  GatewayIntentBits,
  EmbedBuilder,
  ActionRowBuilder,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  REST,
  Routes,
  PermissionsBitField
} = require('discord.js');
const { Pool } = require('pg');
const http = require('http');
const slashCommands = require('./commands.js');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

let memoryDB = {
  matches: {},
  users: {},
  bets: {},
  pickems: { stages: {}, userPicks: {} },
  userChannels: {},
  rankingChannelId: null,
  lastRankingDate: null,
  nextMatchId: 1
};

async function initDB() {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value JSONB)`);
    const res = await pool.query('SELECT value FROM kv_store WHERE key = $1', ['main_db']);

    if (res.rows.length === 0) {
      await pool.query('INSERT INTO kv_store (key, value) VALUES ($1, $2)', ['main_db', JSON.stringify(memoryDB)]);
      console.log('🆕 Utworzono nową bazę danych.');
    } else {
      const loaded = res.rows[0].value || {};
      memoryDB = {
        matches: loaded.matches || {},
        users: loaded.users || {},
        bets: loaded.bets || {},
        pickems: {
          stages: loaded.pickems?.stages || {},
          userPicks: loaded.pickems?.userPicks || {}
        },
        userChannels: loaded.userChannels || {},
        rankingChannelId: loaded.rankingChannelId || null,
        lastRankingDate: loaded.lastRankingDate || null,
        nextMatchId: loaded.nextMatchId || 1
      };
      console.log('✅ Pomyślnie wczytano istniejące dane z bazy!');
    }
  } catch (err) {
    console.error('❌ BŁĄD KRYTYCZNY BAZY DANYCH. Przerywam start bota, aby chronić dane:', err);
    process.exit(1);
  }
}

async function saveDB() {
  try {
    await pool.query(
      'INSERT INTO kv_store (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2',
      ['main_db', JSON.stringify(memoryDB)]
    );
  } catch (err) {
    console.error('❌ Błąd zapisu bazy:', err);
  }
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Bot Major 2026 dziala 24/7!\n');
});
server.listen(process.env.PORT || 3000);

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent]
});

function getWarsawDate() {
  const nowStr = new Date().toLocaleString('en-US', { timeZone: 'Europe/Warsaw' });
  return new Date(nowStr);
}

function parseWarsawDate(dateStr) {
  if (!dateStr) return null;
  try {
    const [datePart, timePart] = dateStr.trim().split(' ');
    const [day, month, year] = datePart.split('-');
    const [hour, minute] = timePart.split(':');
    return new Date(year, month - 1, day, hour, minute);
  } catch (e) {
    return null;
  }
}

async function checkAndLockMatches() {
  const now = getWarsawDate();
  let changed = false;
  for (const [mId, m] of Object.entries(memoryDB.matches)) {
    if (!m.locked && m.closeDate && now >= new Date(m.closeDate)) {
      m.locked = true;
      changed = true;
    }
  }
  if (changed) await saveDB();
}

async function checkDailyRanking() {
  if (!memoryDB.rankingChannelId) return;

  const now = getWarsawDate();
  const currentDateStr = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;

  if (memoryDB.lastRankingDate !== currentDateStr && now.getHours() >= 12) {
    try {
      const channel = await client.channels.fetch(memoryDB.rankingChannelId);
      if (channel) {
        const sorted = Object.entries(memoryDB.users)
          .sort((a, b) => (b[1].points || 0) - (a[1].points || 0))
          .slice(0, 10);

        let desc = sorted.length === 0 ? 'Ranking jest pusty.' : '';
        sorted.forEach(([id, data], i) => {
          desc += `**${i + 1}.** <@${id}> — **${data.points || 0} pkt**\n`;
        });

        const embed = new EmbedBuilder()
          .setTitle('🏆 Codzienny Ranking PGL Major Singapore 2026')
          .setDescription(desc)
          .setColor('#0099ff')
          .setTimestamp();

        await channel.send({ embeds: [embed] });

        memoryDB.lastRankingDate = currentDateStr;
        await saveDB();
        console.log('✅ Wysłano codzienny ranking automatycznie.');
      }
    } catch (err) {
      console.error('❌ Błąd wysyłania codziennego rankingu:', err);
    }
  }
}

client.once('clientReady', async () => {
  await initDB();
  const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
  try {
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: slashCommands });
    console.log('✅ Zarejestrowano komendy Slash!');
  } catch (err) {
    console.error('❌ Błąd rejestracji komend:', err);
  }

  setInterval(async () => {
    await checkAndLockMatches();
    await checkDailyRanking();
  }, 60000);
  console.log(`✅ Bot ${client.user.tag} jest gotowy!`);
});

client.on('interactionCreate', async interaction => {
  try {
    await checkAndLockMatches();

    if (interaction.isChatInputCommand()) {
      const { commandName, options } = interaction;

      if (commandName === 'mojpickem') {
        const stage = options.getString('stage');
        const userId = interaction.user.id;
        const userStages = memoryDB.pickems?.userPicks?.[userId];
        const userPick = userStages ? userStages[stage] : null;

        if (!userPick) {
          return interaction.reply({ content: `📋 Nie masz jeszcze zapisanych typów Pick'Em dla fazy **${stage.toUpperCase()}**.`, ephemeral: true });
        }

        const isPlayoffs = stage === 'playoffs';
        const embed = new EmbedBuilder()
          .setTitle(`🎯 Twoje typy Pick'Em: ${stage.toUpperCase()}`)
          .setColor('#0099ff')
          .addFields(
            { name: isPlayoffs ? '🥊 Ćwierćfinaliści (4)' : '🔥 Bilans 3-0', value: userPick.threeZero || 'Brak', inline: false },
            { name: isPlayoffs ? '⚔️ Półfinaliści (2)' : '❌ Bilans 0-3', value: userPick.zeroThree || 'Brak', inline: false },
            { name: isPlayoffs ? '🏆 Zwycięzca turnieju (1)' : '🛡️ Awans do kolejnej fazy', value: userPick.advancing || 'Brak', inline: false }
          );

        return interaction.reply({ embeds: [embed], ephemeral: true });
      }

      if (commandName === 'mecze') {
        const selectOptions = [];
        for (const [mId, m] of Object.entries(memoryDB.matches)) {
          if (m.locked) continue;
          selectOptions.push({
            label: `Mecz ID ${mId}: ${m.details} (${m.format})`.slice(0, 100),
            value: `bet_match_${mId}`
          });
        }
        if (selectOptions.length === 0) {
          return interaction.reply({ content: 'Brak dostępnych meczów do typowania.', ephemeral: true });
        }
        const row = new ActionRowBuilder().addComponents(
          new StringSelectMenuBuilder()
            .setCustomId('select_match_menu')
            .setPlaceholder('Wybierz mecz...')
            .addOptions(selectOptions.slice(0, 25))
        );
        return interaction.reply({ content: 'Wybierz mecz:', components: [row], ephemeral: true });
      }

      if (commandName === 'mojetypy') {
        const userId = interaction.user.id;
        const userBets = memoryDB.bets[userId];
        if (!userBets || Object.keys(userBets).length === 0) {
          return interaction.reply({ content: 'Nie masz jeszcze typów.', ephemeral: true });
        }
        const entries = Object.entries(userBets);
        let desc = '### Twoje typy (od najnowszych):\n';
        let hiddenCount = 0;

        for (const [mId, b] of entries.reverse()) {
          const match = memoryDB.matches[mId];
          const line = `• **${match ? match.details : 'Mecz ' + mId}** -> ${b.winner} (${b.score})\n`;
          if (desc.length + line.length + 60 > 1950) {
            hiddenCount++;
            continue;
          }
          desc += line;
        }

        if (hiddenCount > 0) {
          desc += `\n*...oraz ${hiddenCount} starszych typów ukrytych dla zmieszczenia w limicie wiadomości.*`;
        }

        return interaction.reply({ content: desc, ephemeral: true });
      }

      if (commandName === 'profil') {
        const userId = interaction.user.id;
        const u = memoryDB.users[userId] || { points: 0, matchStats: { total: 0, correct: 0 }, pickemStats: { total: 0, correct: 0 } };
        const mStats = u.matchStats || { total: 0, correct: 0 };
        const pStats = u.pickemStats || { total: 0, correct: 0 };
        const matchAcc = mStats.total > 0 ? ((mStats.correct / mStats.total) * 100).toFixed(1) : 0;
        const pickemAcc = pStats.total > 0 ? ((pStats.correct / pStats.total) * 100).toFixed(1) : 0;

        return interaction.reply({
          content: `📊 **Twój Profil Typera:**\n🏆 Łączne punkty: **${u.points} pkt**\n\n📆 **Mecze:**\n• Obstawione: **${mStats.total}**\n• Trafione: **${mStats.correct}**\n• Skuteczność: **${matchAcc}%**\n\n🛡️ **Pick'Em:**\n• Obstawione typy: **${pStats.total}**\n• Trafione typy: **${pStats.correct}**\n• Skuteczność: **${pickemAcc}%**`,
          ephemeral: true
        });
      }

      if (commandName === 'ranking') {
        const sorted = Object.entries(memoryDB.users)
          .sort((a, b) => (b[1].points || 0) - (a[1].points || 0))
          .slice(0, 10);
        if (sorted.length === 0) return interaction.reply({ content: 'Ranking jest pusty.', ephemeral: true });
        let desc = '';
        sorted.forEach(([id, data], i) => {
          desc += `${i + 1}. <@${id}> — ${data.points || 0} pkt\n`;
        });
        return interaction.reply({ embeds: [new EmbedBuilder().setTitle('TOP 10').setDescription(desc)] });
      }

      if (commandName === 'ustaw_kanal_rankingu') {
        if (!interaction.member.permissions.has(PermissionsBitField.Flags.Administrator)) {
          return interaction.reply({ content: '❌ Brak uprawnień administratora!', ephemeral: true });
        }
        const channel = options.getChannel('kanal');
        memoryDB.rankingChannelId = channel.id;
        await saveDB();
        return interaction.reply({ content: `✅ Pomyślnie ustawiono kanał <#${channel.id}> do wysyłania codziennego rankingu!`, ephemeral: false });
      }

      if (commandName === 'moj_kanal') {
        const guild = interaction.guild;
        const user = interaction.user;
        if (!memoryDB.userChannels) memoryDB.userChannels = {};
        if (memoryDB.userChannels[user.id]) {
          const ch = guild.channels.cache.get(memoryDB.userChannels[user.id]);
          if (ch) return interaction.reply({ content: `Masz już kanał: <#${ch.id}>`, ephemeral: true });
        }
        const channel = await guild.channels.create({
          name: `typy-${user.username}`.toLowerCase().replace(/[^a-z0-9]/g, ''),
          type: 0,
          permissionOverwrites: [
            { id: guild.id, deny: ['ViewChannel'] },
            { id: user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory'] },
            { id: client.user.id, allow: ['ViewChannel', 'SendMessages', 'ReadMessageHistory', 'ManageChannels'] }
          ]
        });
        memoryDB.userChannels[user.id] = channel.id;
        await saveDB();
        return interaction.reply({ content: `Stworzono kanał: <#${channel.id}>`, ephemeral: true });
      }

      if (commandName === 'druzyny') {
        const stage = options.getString('stage');
        const data = memoryDB.pickems.stages[stage];
        if (!data || !data.teams?.length) return interaction.reply({ content: 'Faza nieskonfigurowana.', ephemeral: true });
        return interaction.reply({ content: data.teams.join(', ').slice(0, 1950) });
      }

      if (commandName === 'pickem') {
        const stage = options.getString('stage');
        const data = memoryDB.pickems.stages[stage];

        if (data?.locked || memoryDB.pickems?.stages?.[stage]?.locked) {
          return interaction.reply({ content: '❌ Ta faza została zamknięta przez administratora. Nie można już zmieniać typów.', ephemeral: true });
        }

        const isPlayoffs = stage === 'playoffs';
        const modal = new ModalBuilder()
          .setCustomId(`modal_pickem_${stage}`)
          .setTitle(isPlayoffs ? "Pick'Em: Play-offy" : `Pick'Em ${stage.toUpperCase()}`);
      if (isPlayoffs) {
          modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p_30').setLabel('4 Zwycięzców Ćwierćfinałów').setStyle(TextInputStyle.Paragraph).setRequired(true)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p_03').setLabel('2 Zwycięzców Półfinałów').setStyle(TextInputStyle.Short).setRequired(true)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p_adv').setLabel('Zwycięzca Turnieju (1 drużyna)').setStyle(TextInputStyle.Short).setRequired(true))
          );
        } else {
          modal.addComponents(
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p_30').setLabel('3-0').setStyle(TextInputStyle.Short).setRequired(true)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p_03').setLabel('0-3').setStyle(TextInputStyle.Short).setRequired(true)),
            new ActionRowBuilder().addComponents(new TextInputBuilder().setCustomId('p_adv').setLabel('Awans (6)').setStyle(TextInputStyle.Paragraph).setRequired(true))
          );
        }
        return await interaction.showModal(modal);
      }

      if (commandName === 'zamknijpickem') {
        const stage = options.getString('stage');
        if (!memoryDB.pickems.stages[stage]) {
          memoryDB.pickems.stages[stage] = { locked: true, teams: [] };
        } else {
          memoryDB.pickems.stages[stage].locked = true;
        }
        await saveDB();
        return interaction.reply({ content: `🔒 Faza **${stage.toUpperCase()}** została zamknięta! Gracze nie mogą już edytować typów.` });
      }

      if (commandName === 'dodajmecz') {
        const tA = options.getString('druzyna_a'),
          tB = options.getString('druzyna_b'),
          fmt = options.getString('format');
        const closeDate = parseWarsawDate(options.getString('data_zamkniecia'));
        if (!closeDate) return interaction.reply({ content: 'Błędna data (DD-MM-YYYY HH:mm).', ephemeral: true });

        const mId = memoryDB.nextMatchId.toString();
        memoryDB.nextMatchId += 1;
        memoryDB.matches[mId] = {
          details: `${tA} vs ${tB}`,
          teamA: tA,
          teamB: tB,
          format: fmt,
          closeDate: closeDate.toISOString(),
          locked: false
        };
        await saveDB();
        return interaction.reply({ content: `Dodano mecz ID ${mId}` });
      }

      if (commandName === 'edytujmecz') {
        const mId = options.getInteger('id').toString();
        const m = memoryDB.matches[mId];
        if (!m) return interaction.reply({ content: 'Nie znaleziono meczu.', ephemeral: true });
        if (options.getString('druzyna_a')) m.teamA = options.getString('druzyna_a');
        if (options.getString('druzyna_b')) m.teamB = options.getString('druzyna_b');
        m.details = `${m.teamA} vs ${m.teamB}`;
        if (options.getString('format')) m.format = options.getString('format');
        const dStr = options.getString('data_zamkniecia');
        if (dStr) {
          const d = parseWarsawDate(dStr);
          if (d) {
            m.closeDate = d.toISOString();
            m.locked = false;
          }
        }
        await saveDB();
        return interaction.reply({ content: `Zaktualizowano mecz ID ${mId}` });
      }

      if (commandName === 'usunmecz') {
        const mId = options.getInteger('id').toString();
        delete memoryDB.matches[mId];
        await saveDB();
        return interaction.reply({ content: `Usunięto mecz ID ${mId}` });
      }

      if (commandName === 'rozliczmecz') {
        const mId = options.getInteger('id').toString();
        const winner = options.getString('zwyciezca').trim().toLowerCase();
        const score = options.getString('wynik').trim().replace(/\s+/g, '');
        const match = memoryDB.matches[mId];
        if (!match) return interaction.reply({ content: 'Nie znaleziono meczu.', ephemeral: true });

        for (const [uId, bets] of Object.entries(memoryDB.bets)) {
          const b = bets[mId];
          if (!b) continue;
          if (!memoryDB.users[uId]) {
            memoryDB.users[uId] = { points: 0, matchStats: { total: 0, correct: 0 }, pickemStats: { total: 0, correct: 0 } };
          }
          memoryDB.users[uId].matchStats.total++;
          if (b.winner.trim().toLowerCase() === winner) {
            if (b.score.trim().replace(/\s+/g, '') === score) {
              memoryDB.users[uId].points += 3;
              memoryDB.users[uId].matchStats.correct++;
              b.result = 3;
            } else {
              memoryDB.users[uId].points += 1;
              memoryDB.users[uId].matchStats.correct++;
              b.result = 1;
            }
          } else {
            b.result = 0;
          }
        }
        delete memoryDB.matches[mId];
        await saveDB();
        return interaction.reply({ content: `Rozliczono mecz ID ${mId}` });
      }

      if (commandName === 'utworzpickem') {
        const stage = options.getString('stage');
        const teams = options.getString('druzyny').split(',').map(t => t.trim()).filter(Boolean);
        if (!memoryDB.pickems.stages[stage]) memoryDB.pickems.stages[stage] = { locked: false, teams: [] };
        memoryDB.pickems.stages[stage].teams = teams;
        await saveDB();
        return interaction.reply({ content: `Skonfigurowano ${stage}` });
      }

      if (commandName === 'rozliczpickem') {
        const stage = options.getString('stage');
        const off30 = options.getString('oficjalne_30').split(',').map(t => t.trim().toLowerCase());
        const off03 = options.getString('oficjalne_03').split(',').map(t => t.trim().toLowerCase());
        const offAdv = options.getString('oficjalne_awans').split(',').map(t => t.trim().toLowerCase());
        const isPlayoffs = stage === 'playoffs';

        for (const [uId, stages] of Object.entries(memoryDB.pickems.userPicks || {})) {
          const p = stages[stage];
          if (!p) continue;

          if (!memoryDB.users[uId]) {
            memoryDB.users[uId] = { points: 0, matchStats: { total: 0, correct: 0 }, pickemStats: { total: 0, correct: 0 } };
          }
          if (!memoryDB.users[uId].pickemStats) {
            memoryDB.users[uId].pickemStats = { total: 0, correct: 0 };
          }

          let pts = 0;
          const list1 = p.threeZero?.split(',').map(t => t.trim().toLowerCase()).filter(Boolean) || [];
          list1.forEach(t => {
            memoryDB.users[uId].pickemStats.total++;
            if (off30.includes(t)) {
              pts += isPlayoffs ? 1 : 3;
              memoryDB.users[uId].pickemStats.correct++;
            }
          });

          const list2 = p.zeroThree?.split(',').map(t => t.trim().toLowerCase()).filter(Boolean) || [];
          list2.forEach(t => {
            memoryDB.users[uId].pickemStats.total++;
            if (off03.includes(t)) {
              pts += isPlayoffs ? 2 : 3;
              memoryDB.users[uId].pickemStats.correct++;
            }
          });

          const list3 = p.advancing?.split(',').map(t => t.trim().toLowerCase()).filter(Boolean) || [];
          list3.forEach(t => {
            memoryDB.users[uId].pickemStats.total++;
            if (offAdv.includes(t)) {
              pts += isPlayoffs ? 3 : 1;
              memoryDB.users[uId].pickemStats.correct++;
            }
          });

          memoryDB.users[uId].points += pts;
        }

        await saveDB();
        return interaction.reply({ content: `Rozliczono Pick'Em dla ${stage} i zaktualizowano statystyki!` });
      }

      if (commandName === 'resetranking') {
        memoryDB.users = {};
        await saveDB();
        return interaction.reply({ content: 'Zresetowano ranking.', ephemeral: true });
      }
    } else if (interaction.isStringSelectMenu()) {
      if (interaction.customId === 'select_match_menu') {
        const mId = interaction.values[0].replace('bet_match_', '');
        const match = memoryDB.matches[mId];
        if (!match || match.locked) return interaction.reply({ content: 'Mecz niedostępny.', ephemeral: true });

        const modal = new ModalBuilder()
          .setCustomId(`modal_bet_${mId}`)
          .setTitle(`Typ: ${match.details}`.slice(0, 45))
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('bet_winner')
                .setLabel('Zwycięzca meczu')
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('bet_score')
                .setLabel('Wynik (np. 2:0, 2:1)')
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
            )
          );
        return await interaction.showModal(modal);
      }
    } else if (interaction.isModalSubmit()) {
      if (interaction.customId.startsWith('modal_bet_')) {
        const mId = interaction.customId.replace('modal_bet_', '');
        const match = memoryDB.matches[mId];
        if (!match || match.locked) {
          return interaction.reply({ content: '❌ Ten mecz jest już zamknięty.', ephemeral: true });
        }
        const winner = interaction.fields.getTextInputValue('bet_winner').trim();
        const score = interaction.fields.getTextInputValue('bet_score').trim();
        const userId = interaction.user.id;

        if (!memoryDB.bets[userId]) memoryDB.bets[userId] = {};
        memoryDB.bets[userId][mId] = { winner, score };
        await saveDB();

        return interaction.reply({
          content: `✅ Zapisano typ na **${match.details}**: **${winner}** (${score})`,
          ephemeral: true
        });
      }

      if (interaction.customId.startsWith('modal_pickem_')) {
        const stage = interaction.customId.replace('modal_pickem_', '');
        const userId = interaction.user.id;
        if (!memoryDB.pickems.userPicks[userId]) memoryDB.pickems.userPicks[userId] = {};
        memoryDB.pickems.userPicks[userId][stage] = {
          threeZero: interaction.fields.getTextInputValue('p_30').trim(),
          zeroThree: interaction.fields.getTextInputValue('p_03').trim(),
          advancing: interaction.fields.getTextInputValue('p_adv').trim()
        };
        await saveDB();

        return interaction.reply({
          content: `✅ Zapisano Twoje typy Pick'Em dla fazy **${stage.toUpperCase()}**!`,
          ephemeral: true
        });
      }
    }
  } catch (err) {
    console.error('❌ Błąd obsługi interakcji:', err);
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: '❌ Wystąpił błąd podczas wykonywania tej akcji.', ephemeral: true }).catch(() => {});
    }
  }
});

process.on('unhandledRejection', err => {
  console.error('❌ Nieobsłużone odrzucenie Promise:', err);
});

process.on('uncaughtException', err => {
  console.error('❌ Nieobsłużony wyjątek:', err);
});

client.login(process.env.DISCORD_TOKEN);
        const modal = new ModalBuilder()
          .setCustomId(`modal_bet_${mId}`)
          .setTitle(`Typ: ${match.details}`.slice(0, 45))
          .addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('bet_winner')
                .setLabel('Zwycięzca meczu')
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
            ),
            new ActionRowBuilder().addComponents(
              new TextInputBuilder()
                .setCustomId('bet_score')
                .setLabel('Wynik (np. 2:0, 2:1)')
                .setStyle(TextInputStyle.Short)
                .setRequired(true)
            )
          );
        return await interaction.showModal(modal);
      }
    } else if (interaction.isModalSubmit()) {
      if (interaction.customId.startsWith('modal_bet_')) {
        const mId = interaction.customId.replace('modal_bet_', '');
        const match = memoryDB.matches[mId];
        if (!match || match.locked) {
          return interaction.reply({ content: '❌ Ten mecz jest już zamknięty.', ephemeral: true });
        }
        const winner = interaction.fields.getTextInputValue('bet_winner').trim();
        const score = interaction.fields.getTextInputValue('bet_score').trim();
        const userId = interaction.user.id;

        if (!memoryDB.bets[userId]) memoryDB.bets[userId] = {};
        memoryDB.bets[userId][mId] = { winner, score };
        await saveDB();

        return interaction.reply({
          content: `✅ Zapisano typ na **${match.details}**: **${winner}** (${score})`,
          ephemeral: true
        });
      }

      if (interaction.customId.startsWith('modal_pickem_')) {
        const stage = interaction.customId.replace('modal_pickem_', '');
        const userId = interaction.user.id;
        if (!memoryDB.pickems.userPicks[userId]) memoryDB.pickems.userPicks[userId] = {};
        memoryDB.pickems.userPicks[userId][stage] = {
          threeZero: interaction.fields.getTextInputValue('p_30').trim(),
          zeroThree: interaction.fields.getTextInputValue('p_03').trim(),
          advancing: interaction.fields.getTextInputValue('p_adv').trim()
        };
        await saveDB();

        return interaction.reply({
          content: `✅ Zapisano Twoje typy Pick'Em dla fazy **${stage.toUpperCase()}**!`,
          ephemeral: true
        });
      }
    }
  } catch (err) {
    console.error('❌ Błąd obsługi interakcji:', err);
    if (!interaction.replied && !interaction.deferred) {
      await interaction.reply({ content: '❌ Wystąpił błąd podczas wykonywania tej akcji.', ephemeral: true }).catch(() => {});
    }
  }
});

process.on('unhandledRejection', err => {
  console.error('❌ Nieobsłużone odrzucenie Promise:', err);
});

process.on('uncaughtException', err => {
  console.error('❌ Nieobsłużony wyjątek:', err);
});

async function startBot() {
  await initDB();

  client.once('ready', async () => {
    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_TOKEN);
    try {
      await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), { body: slashCommands });
      console.log('✅ Zarejestrowano komendy Slash!');
    } catch (err) {
      console.error('❌ Błąd rejestracji komend:', err);
    }

    setInterval(async () => {
      await checkAndLockMatches();
      await checkDailyRanking();
    }, 60000);

    console.log(`✅ Bot ${client.user.tag} jest gotowy!`);
  });

  if (!process.env.DISCORD_TOKEN) {
    console.error('❌ Brak DISCORD_TOKEN w zmiennych środowiskowych!');
    return;
  }

  try {
    await client.login(process.env.DISCORD_TOKEN);
  } catch (err) {
    console.error('❌ Błąd logowania do Discorda (sprawdź DISCORD_TOKEN):', err);
  }
}

startBot();
        
