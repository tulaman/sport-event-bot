'use strict';

module.exports = {
  async up(queryInterface, Sequelize) {
    // На базе, созданной sync(), часть колонок уже есть: добавляем только недостающие
    const columns = await queryInterface.describeTable('users');
    const addColumn = async (name, definition) => {
      if (!columns[name]) await queryInterface.addColumn('users', name, definition);
    };

    await addColumn('last_message_date', {
      type: Sequelize.DATE,
      allowNull: true,
      comment: 'Date of user\'s last message in the group'
    });

    await addColumn('last_reaction_date', {
      type: Sequelize.DATE,
      allowNull: true,
      comment: 'Date of user\'s last reaction in the group'
    });

    await addColumn('last_bot_activity_date', {
      type: Sequelize.DATE,
      allowNull: true,
      comment: 'Date of user\'s last activity in the bot (event creation/participation)'
    });

    await addColumn('is_active', {
      type: Sequelize.BOOLEAN,
      defaultValue: true,
      allowNull: false,
      comment: 'Whether user is considered active based on recent activity'
    });

    await addColumn('is_exempt_from_activity_check', {
      type: Sequelize.BOOLEAN,
      defaultValue: false,
      allowNull: false,
      comment: 'Whether user is exempt from activity monitoring'
    });

    // Add index for performance
    const indexes = (await queryInterface.showIndex('users')).map((index) => index.name);
    for (const [column, name] of [
      ['is_active', 'idx_users_is_active'],
      ['is_exempt_from_activity_check', 'idx_users_is_exempt']
    ]) {
      if (!indexes.includes(name)) {
        await queryInterface.addIndex('users', [column], { name });
      }
    }
  },

  async down(queryInterface, Sequelize) {
    // Remove indexes first
    await queryInterface.removeIndex('users', 'idx_users_is_active');
    await queryInterface.removeIndex('users', 'idx_users_is_exempt');

    // Remove columns
    await queryInterface.removeColumn('users', 'last_message_date');
    await queryInterface.removeColumn('users', 'last_reaction_date');
    await queryInterface.removeColumn('users', 'last_bot_activity_date');
    await queryInterface.removeColumn('users', 'is_active');
    await queryInterface.removeColumn('users', 'is_exempt_from_activity_check');
  }
};