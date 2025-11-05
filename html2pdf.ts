import chromium from "@sparticuz/chromium";
import * as puppeteer from "puppeteer-core";
import AWS from "aws-sdk";
import { PDFOptions } from "puppeteer-core";

const s3 = new AWS.S3({ signatureVersion: "v4" });

const bucketName = "pdf-maker-pdf.storage-snd";
const kmsKeyId = "a8aa59dc-88f4-48e1-90da-69b63f02d055";

// Si usas un layer custom, puedes mantenerlo; si no, deja vacío y chromium lo autodetecta.
const layerExecutablePath = "/opt/nodejs/node_modules/@sparticuz/chromium/bin";

type DatosGenericos = Record<string, any>;

// --- Utilidades de reemplazo ---
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const makeTagRegex = (key: string) =>
  new RegExp(`{{\\s*${escapeRegExp(key)}\\s*}}`, "g");

const replaceStaticPlaceholders = (html: string, datos: DatosGenericos) => {
  let out = html;
  for (const key in datos) {
    if (!Object.prototype.hasOwnProperty.call(datos, key)) continue;
    const value = datos[key];
    out = out.replace(makeTagRegex(key), String(value ?? ""));
  }
  return out;
};

/**
 * Reemplaza:
 *  - Placeholders escalares: {{campo}}
 *  - Repetidores por array:  {{gastos}}  y, si existe en el HTML, {{gastos2}}
 *    (ambos usan el mismo array de datos si está disponible)
 */
const replacePlaceholders = (html: string, datos: DatosGenericos): string => {
  let out = html;

  // 1) Primero los escalares
  for (const key in datos) {
    if (!Object.prototype.hasOwnProperty.call(datos, key)) continue;
    const value = datos[key];
    if (!Array.isArray(value)) {
      out = out.replace(makeTagRegex(key), String(value ?? ""));
    }
  }

  // 2) Luego los arrays (repetidores)
  for (const key in datos) {
    if (!Object.prototype.hasOwnProperty.call(datos, key)) continue;
    const value = datos[key];
    if (Array.isArray(value)) {
      // Bloque principal del array con estructura genérica (ajústalo a tu plantilla)
      let rows = "";
      let i = 1;
      for (const item of value) {
        rows += `
          <tr>
            <td id="${key}descripcion${i}">${item.descripcion ?? ""}</td>
            <td id="${key}presentado${i}">${item.presentado ?? ""}</td>
            <td id="${key}elegible${i}">${item.elegible ?? ""}</td>
          </tr>
        `;
        i++;
      }
      out = out.replace(makeTagRegex(key), rows);

      // Si el HTML contiene {{gastos2}} y tenemos el mismo array, generamos el segundo bloque
      if (key === "gastos" && /{{\s*gastos2\s*}}/.test(out)) {
        let rows2 = "";
        let j = 1;
        for (const item of value) {
          rows2 += `
            <tr>
              <td id="gastos2descripcion${j}">${item.descripcion ?? ""}</td>
              <td id="gastos2presentado${j}">${item.presentado ?? ""}</td>
              <td id="gastos2noElegible${j}">${item.noElegible ?? ""}</td>
              <td id="gastos2elegible${j}">${item.elegible ?? ""}</td>
            </tr>
          `;
          j++;
        }
        out = out.replace(makeTagRegex("gastos2"), rows2);
      }
    }
  }

  return out;
};

const generatePresignedUrl = async (bucketName: string, fileName: string) => {
  try {
    return await s3.getSignedUrlPromise("getObject", {
      Bucket: bucketName,
      Key: fileName,
      Expires: 300, // 5 min
    });
  } catch (error) {
    console.error("Error al generar el enlace prefirmado:", error);
    return null;
  }
};

// --- PDF Options ---
const defaultPdfOptions: puppeteer.PDFOptions = {
  format: "A4",
  printBackground: true,
  displayHeaderFooter: true,
  // IMPORTANTE: reserva margen para que se vean header/footer
  margin: { top: "60px", bottom: "60px", left: "12mm", right: "12mm" },
  footerTemplate:
    "<div style='font-size:10px;margin:0 auto; text-align:center; width:100%; color:#333;'><span class='pageNumber'></span>/<span class='totalPages'></span></div>",
};

export const generatePdf = async (
  html: string,
  pdfOptions: PDFOptions | undefined,
  datos: Record<string, any>
): Promise<{ pdfUrl: string | null; htmlUrl: string | null }> => {
  let pdfPresignedUrl: string | null = null;
  let htmlPresignedUrl: string | null = null;
  let browser: puppeteer.Browser | null = null;

  try {
    // 1) Lanzar Chromium
    browser = await puppeteer.launch({
      args: chromium.args,
      executablePath: await chromium.executablePath(layerExecutablePath),
      headless: true // Lambda siempre headless
    });

    // Helper seguro para S3.getObject
    const getS3Object = async (params: AWS.S3.GetObjectRequest) => {
      try {
        return await s3.getObject(params).promise();
      } catch (error: any) {
        if (error.code === "NoSuchKey") {
          console.warn(`El archivo ${params.Key} no existe en S3.`);
          return null;
        }
        throw error;
      }
    };

    // 2) Plantilla principal del PDF
    const s3GetParamsPdf = {
      Bucket: bucketName,
      Key: `${datos.plantilla}.html`, // p.ej. "plantilla.html"
    };
    const s3ObjectPdf = await getS3Object(s3GetParamsPdf);
    if (!s3ObjectPdf?.Body) throw new Error("No se pudo obtener la plantilla PDF");

    // 3) Plantilla cuerpo del correo
    const s3GetParamsCorreo = {
      Bucket: bucketName,
      Key: "cuerpoDeCorreo.html",
    };
    const s3ObjectCorreo = await getS3Object(s3GetParamsCorreo);
    if (!s3ObjectCorreo?.Body)
      throw new Error("No se pudo obtener la plantilla cuerpoDeCorreo");

    // 4) Header/Footer (opcionales)
    const s3GetParamsHeader = {
      Bucket: bucketName,
      Key: `${datos.plantilla}header.html`,
    };
    const s3ObjectHeader = await getS3Object(s3GetParamsHeader);

    const s3GetParamsFooter = {
      Bucket: bucketName,
      Key: `${datos.plantilla}footer.html`,
    };
    const s3ObjectFooter = await getS3Object(s3GetParamsFooter);

    // 5) To string
    const pdfTemplateHtml = s3ObjectPdf.Body.toString("utf-8");
    let correoTemplateHtml = s3ObjectCorreo.Body.toString("utf-8");

    // 6) Reemplazos
    const pdfHtml = replacePlaceholders(pdfTemplateHtml, datos);

    // 7) PDF options por "plantilla"
    const HondurasPDFOptions: puppeteer.PDFOptions = {
      ...defaultPdfOptions,
      headerTemplate:
        s3ObjectHeader?.Body
          ? replaceStaticPlaceholders(
              s3ObjectHeader.Body.toString("utf-8").replace(/\s\s+/g, " "),
              datos
            )
          : "<div></div>",
      footerTemplate:
        s3ObjectFooter?.Body
          ? replaceStaticPlaceholders(
              s3ObjectFooter.Body.toString("utf-8").replace(/\s\s+/g, " "),
              datos
            )
          : defaultPdfOptions.footerTemplate!,
    };

    // 8) Render
    const page = await browser.newPage();
    await page.setContent(pdfHtml, { waitUntil: ["domcontentloaded", "networkidle0"] });
    await page.emulateMediaType("print");

    // 9) Escoge opciones finales
    const finalPdfOptions =
      datos.plantilla === "plantillaFernando" ? HondurasPDFOptions : defaultPdfOptions;

    // 10) PDF buffer
    const pdfBuffer = await page.pdf(finalPdfOptions);

    // 11) Subida PDF a S3
    const pdfFileName = `${datos.plantilla}${datos.asegurado}.pdf`.replace(
      "PLANTILLA",
      "GENERADO"
    );
    await s3
      .upload({
        Bucket: bucketName,
        Key: pdfFileName,
        Body: pdfBuffer,
        ContentType: "application/pdf",
        ServerSideEncryption: "aws:kms",
        SSEKMSKeyId: kmsKeyId,
      })
      .promise();

    // 12) Presigned PDF
    pdfPresignedUrl = await generatePresignedUrl(bucketName, pdfFileName);

    // 13) Cuerpo correo con url del PDF
    correoTemplateHtml = replacePlaceholders(correoTemplateHtml, {
      ...datos,
      pdfUrl: pdfPresignedUrl ?? "",
    });

    // 14) Subimos el HTML del correo
    const correoFileName = `cuerpoDeCorreo_${datos.asegurado}.html`;
    await s3
      .upload({
        Bucket: bucketName,
        Key: correoFileName,
        Body: correoTemplateHtml,
        ContentType: "text/html; charset=utf-8",
        ServerSideEncryption: "aws:kms",
        SSEKMSKeyId: kmsKeyId,
      })
      .promise();

    // 15) Presigned del HTML correo
    htmlPresignedUrl = await generatePresignedUrl(bucketName, correoFileName);
  } catch (e) {
    console.error("Error al generar el PDF o subir a S3:", e);
  } finally {
    if (browser) await browser.close();
  }

  return { pdfUrl: pdfPresignedUrl, htmlUrl: htmlPresignedUrl };
};

// ===== Handler para AWS Lambda =====
export const handler = async (event: any) => {
  // Si viene de API Gateway, el body es string; si se invoca directo, puede venir ya parseado
  const payload = typeof event?.body === "string" ? JSON.parse(event.body) : (event || {});
  const { html = "", pdfOptions = undefined, datos = {} } = payload;

  const result = await generatePdf(html, pdfOptions as PDFOptions | undefined, datos);

  return {
    statusCode: 200,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(result)
  };
};
