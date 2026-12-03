'use strict';

// Приложение работает с таблицей Participant (through: 'Participant' в db.js),
// а начальная миграция создавала Participants. На базе, созданной sync(),
// Participant уже есть, и начальная миграция добавляет рядом пустую Participants.
const hasUniquePair = async (queryInterface) => {
  const indexes = await queryInterface.showIndex('Participant');
  return indexes.some((index) => {
    const columns = index.fields.map((field) => field.attribute).sort().join();
    return (index.unique || index.primary) && columns === 'event_id,user_id';
  });
};

module.exports = {
  async up(queryInterface) {
    const tables = await queryInterface.showAllTables();
    if (!tables.includes('Participant')) {
      await queryInterface.renameTable('Participants', 'Participant');
    } else if (tables.includes('Participants')) {
      const [rows] = await queryInterface.sequelize.query('SELECT 1 FROM Participants LIMIT 1');
      if (rows.length) {
        throw new Error('Данные есть и в Participants, и в Participant: объедини вручную');
      }
      await queryInterface.dropTable('Participants');
    }

    if (!(await hasUniquePair(queryInterface))) {
      await queryInterface.addIndex('Participant', ['event_id', 'user_id'], {
        unique: true,
        name: 'participant_event_user_unique'
      });
    }
  },

  async down(queryInterface) {
    const indexes = await queryInterface.showIndex('Participant');
    if (indexes.some((index) => index.name === 'participant_event_user_unique')) {
      await queryInterface.removeIndex('Participant', 'participant_event_user_unique');
    }
    await queryInterface.renameTable('Participant', 'Participants');
  }
};
