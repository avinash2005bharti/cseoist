import apiClient from './client.js';

export const openGoogleSheet = async (type) => {
  const sheetWindow = window.open('about:blank', '_blank');
  if (!sheetWindow) {
    window.alert('Allow pop-ups to open the Google spreadsheet.');
    return;
  }

  try {
    const response = await apiClient.get('/google-sheets/links');
    const url = response.data?.[type];
    if (!url) {
      throw new Error(
        type === 'leaves'
          ? 'The Leave spreadsheet is not configured. Add GOOGLE_SHEETS_LEAVES_SPREADSHEET_ID to backend/.env.'
          : 'The Considerations spreadsheet is not configured in backend/.env.'
      );
    }
    sheetWindow.location.replace(url);
  } catch (error) {
    sheetWindow.close();
    const message = typeof error === 'string'
      ? error
      : error?.message || 'Unable to open the Google spreadsheet.';
    window.alert(message);
  }
};

export default { openGoogleSheet };
